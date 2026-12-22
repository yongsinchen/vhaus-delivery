import { createContext, useContext, useState, useEffect, useRef } from "react";
import { createClient } from "@supabase/supabase-js";
import { normalizePermissionKeys, normalizePermissionResponse, normalizeAvailableCompanies, isValidCompanyId, readStoredCompanyId } from "./safeData";

const SUPABASE_URL = "https://lrfyjcupucpdqmbqqbbk.supabase.co";
const SUPABASE_KEY = "sb_publishable_eAA_n21UDdPrecDlwfa8xQ_3PmFAMkm";
export const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const AuthContext = createContext(null);

// ── Role helpers ──────────────────────────────────────────────────
export const ROLES = {
  MASTER: "master",
  MANAGER: "manager",
  COMPANY_ADMIN: "company_admin",
  SALESMAN: "salesman",
  FINANCE: "finance",
};

export const roleLabel = r => ({
  master: "Master", super_admin: "Super Admin",
  director: "Director", manager: "Manager",
  sales_manager: "Sales Manager", operation_manager: "Operation Manager",
  company_admin: "Company Admin",
  salesman: "Salesman", part_time: "Part-time",
  short_term_part_time: "Short-Term Part-time",
  branch_operation_admin: "Branch Operation Admin", finance: "Finance",
  warehouse: "Warehouse", operation: "Warehouse",
  driver: "Driver", viewer: "Viewer",
}[r] || r);

export const can = (user, action) => {
  if (!user) return false;
  // Part-time is a salesman-equivalent role — treat it as salesman for every
  // permission/UI decision (the stored role stays 'part_time' for labeling).
  const role = user.role === "part_time" ? "salesman" : user.role;

  // Manager was split into Sales Manager (revenue side) and Operation Manager
  // (fulfilment side). Legacy "manager" keeps full access on both sides.
  const salesSide = ["master", "manager", "sales_manager"];       // orders / commission / payments / services
  const opsSide   = ["master", "manager", "operation_manager"];   // deliveries / warehouse / catalogue / DO review
  // short_term_part_time can CREATE/EDIT orders (like a salesman) but nothing
  // else — no payment recording, no delete, no other tabs. It is intentionally
  // NOT aliased to salesman above; App.js narrows its nav to Orders + Commission.
  const orderCapable = [...salesSide, "company_admin", "salesman", "short_term_part_time", "branch_operation_admin"];

  const rules = {
    // Tab visibility
    viewSummary:          true,
    viewMonthly:          role !== "finance",
    viewService:          role !== "finance",
    viewDaily:            role !== "finance",
    viewSchedule:         true,
    viewFlagged:          role !== "finance",
    viewServicePending:   salesSide.includes(role),
    viewDoReview:         opsSide.includes(role),
    viewAddOrder:         orderCapable.includes(role),
    viewFinance:          [...salesSide, "salesman", "finance"].includes(role),

    // Schedule edit (fulfilment side + company admin)
    editSchedule:         [...opsSide, "company_admin"].includes(role),
    // Moving a Delivery Order's date (PATCH /delivery-orders/:id — what Schedule Import "move" and the
    // board's Reschedule call) is a SEPARATE backend permission from editing the schedule.
    editDeliveryOrder:    [...opsSide, "company_admin"].includes(role),

    // Order actions (revenue side + company admin + salesman)
    addOrder:             orderCapable.includes(role),
    editOrder:            orderCapable.includes(role),
    deleteOrder:          salesSide.includes(role),
    recordPayment:        [...salesSide, "salesman", "branch_operation_admin"].includes(role),

    // User management — Master only (the two new managers cannot; legacy
    // manager retained until existing managers are reassigned).
    manageUsers:          ["master", "manager"].includes(role),
    manageCompanies:      role === "master",

    // Service pending (revenue side) / DO review (fulfilment side)
    convertServicePending: salesSide.includes(role),
    resolveDoReview:      opsSide.includes(role),
  };

  return rules[action] ?? false;
};

// Can this user see this order?
export const canSeeOrder = (user, order) => {
  if (!user) return false;
  if (["master","manager","company_admin","finance","branch_operation_admin"].includes(user.role)) return true;
  if (["salesman", "part_time", "short_term_part_time"].includes(user.role)) {
    const salesmen = (order.salesman || order.salesman_name || "")
      .split("/").map(s => s.trim().toLowerCase());
    return salesmen.includes((user.salesman_name || "").toLowerCase());
  }
  return false;
};

const API = process.env.REACT_APP_BOT_API || "https://vhaus-bot-production.up.railway.app";

// ── Auth Provider ─────────────────────────────────────────────────
// GET /auth/profile with a time limit and a short retry. A server that is
// restarting (deploy), cold or briefly unreachable answers with a network
// error / 5xx / nothing at all — try again a couple of times before giving up,
// and never wait forever (it used to: the boot screen could hang for good).
export const PROFILE_TIMEOUT_MS = 15000;
export const PROFILE_RETRY_DELAYS_MS = [1000, 3000];
async function fetchProfileWithRetry(headers, { timeoutMs = PROFILE_TIMEOUT_MS, delays = PROFILE_RETRY_DELAYS_MS } = {}) {
  for (let attempt = 0; ; attempt++) {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetch(`${API}/auth/profile`, { headers, ...(ctrl ? { signal: ctrl.signal } : {}) });
      if (res.status >= 500) throw new Error(`server ${res.status}`);
      return res;
    } catch (e) {
      if (attempt >= delays.length) throw e;
      await new Promise(r => setTimeout(r, delays[attempt]));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export function AuthProvider({ children }) {
  const [session, setSession] = useState(null);
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [availableCompanies, setAvailableCompanies] = useState([]);
  const [activeCompanyId, setActiveCompanyId] = useState(() => readStoredCompanyId());
  const [activeRoleKey, setActiveRoleKey] = useState(null);
  const [permissions, setPermissions] = useState({});
  // The session is valid but the profile could not be loaded (server restarting,
  // weak connection, timeout). Shown as "Can't reach PulseOS — Retry", never as
  // the login page — the user IS logged in.
  const [profileError, setProfileError] = useState(null);

  const userRef = useRef(null);
  useEffect(() => { userRef.current = user; }, [user]);

  // Auth user id we last loaded a profile for. Used to ignore spurious
  // onAuthStateChange re-fires (token refresh / tab focus) that would otherwise
  // re-render the whole app and close any open native picker mid-interaction.
  const loadedUserIdRef = useRef(null);

  const getToken = async () => {
    const { data } = await supabase.auth.getSession();
    return data?.session?.access_token || "";
  };

  const authFetch = async (url, opts = {}) => {
    const token = await getToken();
    const headers = { ...opts.headers, Authorization: `Bearer ${token}` };
    if (activeCompanyId) headers["X-Company-ID"] = activeCompanyId;
    return fetch(url, { ...opts, headers });
  };

  const loadPermissions = async () => {
    try {
      const res = await authFetch(`${API}/permissions/effective`);
      if (res.ok) {
        const data = await res.json();
        // permissions may be an array of keys or an object map — normalized once
        // (fail-closed: anything unrecognized is an EMPTY set, never a guess)
        setPermissions(new Set(normalizePermissionResponse(data?.permissions)));
        if (isValidCompanyId(data?.activeCompanyId)) setActiveCompanyId(data.activeCompanyId);
        if (typeof data?.roleKey === "string" && data.roleKey) setActiveRoleKey(data.roleKey);
      }
    } catch (e) { console.error("loadPermissions error:", e); }
  };

  // The ONE place /auth/profile's companies / active company / role / permissions
  // enter state. Every field is normalized (fail-closed): a wrong-shaped value
  // becomes empty/null rather than a permissive default, so a bad response can
  // never grant access or crash a downstream .some/.map/.has. Returns true when
  // a usable permission list was applied (false -> caller refreshes from the
  // server's /permissions/effective).
  const applyProfileAuth = (d) => {
    setAvailableCompanies(normalizeAvailableCompanies(d?.availableCompanies));
    if (isValidCompanyId(d?.activeCompanyId)) {
      setActiveCompanyId(d.activeCompanyId);
      try { localStorage.setItem("pulseActiveCompanyId", d.activeCompanyId); } catch {}
    }
    const role = typeof d?.effectiveRole === "string" && d.effectiveRole ? d.effectiveRole
      : (typeof d?.activeRoleKey === "string" && d.activeRoleKey ? d.activeRoleKey : null);
    if (role) setActiveRoleKey(role);
    const perms = normalizePermissionKeys(d?.effectivePermissions);
    // Always REPLACE (never keep a previous user's/company's set): an empty or
    // malformed list leaves the user with no engine permissions until the
    // server refresh answers.
    setPermissions(new Set(perms));
    return perms.length > 0;
  };

  // `token` comes from the session the caller already holds — never awaited
  // from supabase.auth inside its own onAuthStateChange callback (that can
  // dead-lock the auth client and freeze the boot screen).
  const loadUserProfile = async (authUser, token) => {
    loadedUserIdRef.current = authUser?.id ?? null;
    setProfileError(null);
    if (!authUser) { setUser(null); setPermissions(new Set()); setActiveRoleKey(null); setAvailableCompanies([]); setLoading(false); return; }
    // First sign-in / initial boot: flip loading back on so the app shows the
    // boot screen instead of a frozen login page. Skip on token refresh
    // (user already loaded) to avoid flashing the loader mid-session.
    if (!userRef.current) setLoading(true);
    try {
      const tok = token || (await supabase.auth.getSession()).data?.session?.access_token || "";
      const headers = { Authorization: `Bearer ${tok}` };
      if (activeCompanyId) headers["X-Company-ID"] = activeCompanyId;
      const res = await fetchProfileWithRetry(headers);
      if (!res.ok) {
        console.error("Profile fetch failed:", res.status);
        if (res.status === 403 && activeCompanyId) {
          // Stale company in localStorage — clear and retry without header
          console.warn("Clearing stale company ID and retrying profile");
          localStorage.removeItem("pulseActiveCompanyId");
          setActiveCompanyId(null);
          const retry = await fetchProfileWithRetry({ Authorization: `Bearer ${tok}` });
          if (retry.ok) { const d = await retry.json(); setUser({ ...d, email: authUser.email }); if (!applyProfileAuth(d)) setTimeout(loadPermissions, 100); setLoading(false); return; }
        }
        // 401 / 403 / 404: the account really can't use the app → login page.
        loadedUserIdRef.current = null;
        setUser(null); setLoading(false); return;
      }
      const data = await res.json();
      setUser({ ...data, email: authUser.email });
      // Empty/malformed effectivePermissions -> canonical server refresh
      if (!applyProfileAuth(data)) setTimeout(loadPermissions, 100);
    } catch (e) {
      // Server unreachable / restarting / timed out after the retries. The
      // session is still valid, so this is NOT "logged out": show Retry, and
      // forget the loaded user so a fresh sign-in event reloads the profile
      // (it used to be ignored — the login page then hung on "Signing you in…").
      console.error("loadUserProfile error:", e);
      loadedUserIdRef.current = null;
      setUser(null);
      setProfileError("Can't reach the PulseOS server right now.");
    }
    setLoading(false);
  };

  const retryProfile = async () => {
    const { data } = await supabase.auth.getSession();
    const s = data?.session || null;
    setSession(s);
    await loadUserProfile(s?.user ?? null, s?.access_token);
  };

  const switchCompany = async (companyId) => {
    try {
      const res = await authFetch(`${API}/auth/switch-company`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ company_id: companyId }),
      });
      if (!res.ok) { const d = await res.json(); alert(d.error || "Failed to switch"); return false; }
      const data = await res.json();
      if (!isValidCompanyId(data?.activeCompanyId)) return false;
      setActiveCompanyId(data.activeCompanyId);
      setActiveRoleKey(data.effectiveRole || data.activeRoleKey);
      setPermissions(new Set(normalizePermissionKeys(data.effectivePermissions)));
      localStorage.setItem("pulseActiveCompanyId", data.activeCompanyId);
      return true;
    } catch (e) { console.error("switchCompany error:", e); return false; }
  };

  useEffect(() => {
    supabase.auth.getSession().then(({ data: { session } }) => {
      setSession(session);
      loadUserProfile(session?.user ?? null, session?.access_token);
    }).catch(e => { console.error("getSession error:", e); setLoading(false); });
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "PASSWORD_RECOVERY") {
        // Redirect to password reset page
        window.location.href = "/reset-password";
        return;
      }
      // TOKEN_REFRESHED (auto token rotation) and SIGNED_IN re-fires on tab focus
      // don't change who is logged in, but the session object is a new reference
      // each time. Calling setSession / reloading the profile on them re-renders the
      // whole app and closes any open native picker (e.g. the arrival-date calendar
      // commits today's date mid-selection). Bail out before touching any state.
      // Components read the live token via supabase.auth.getSession(), not this
      // context's `session`, so skipping the update here is safe.
      const newUserId = session?.user?.id ?? null;
      if ((event === "TOKEN_REFRESHED" || event === "SIGNED_IN") && newUserId && newUserId === loadedUserIdRef.current) {
        return;
      }
      // Deferred out of the auth callback (supabase-js: awaiting auth calls
      // inside onAuthStateChange can dead-lock); the session's own token is used.
      setTimeout(() => {
        setSession(session);
        loadUserProfile(session?.user ?? null, session?.access_token);
      }, 0);
    });
    return () => subscription.unsubscribe();
  }, []); // eslint-disable-line

  const signIn = async (email, password) => {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    return error;
  };

  const signOut = async () => {
    await supabase.auth.signOut();
    setUser(null);
    setSession(null);
  };

  // Backward-compat alias: old can() action names → permission engine action keys
  const PERM_ALIASES = {
    viewSummary: null, viewMonthly: "DASHBOARD_VIEW", viewService: "SERVICE_VIEW",
    viewDaily: "DASHBOARD_VIEW", viewSchedule: "DELIVERY_VIEW", viewFlagged: "DASHBOARD_VIEW",
    viewServicePending: "SERVICE_VIEW", viewDoReview: "SUPPLIER_DO_REVIEW",
    viewAddOrder: "ORDERS_CREATE", viewFinance: "FINANCE_VIEW",
    editSchedule: "DELIVERY_EDIT", editDeliveryOrder: "DELIVERY_ORDER_EDIT", addOrder: "ORDERS_CREATE",
    editOrder: "ORDERS_EDIT", deleteOrder: "ORDERS_DELETE",
    recordPayment: "FINANCE_RECORD_PAYMENT", manageUsers: "SYSTEM_MANAGE_USERS",
    manageCompanies: "SYSTEM_MANAGE_COMPANIES",
    convertServicePending: "SERVICE_CREATE", resolveDoReview: "SUPPLIER_DO_REVIEW",
  };

  const canPerm = (actionKey) => {
    if (!user) return false;
    // super_admin / master bypass
    if (user.role === "master" || activeRoleKey === "master") return true;
    // Check permissions Set directly (for engine action keys like ORDERS_VIEW)
    if (permissions instanceof Set && permissions.size > 0) {
      // Direct key check (ORDERS_VIEW)
      if (permissions.has(actionKey)) return true;
      // Alias lookup (editOrder → ORDERS_EDIT)
      const aliased = PERM_ALIASES[actionKey];
      if (aliased === null) return true; // null = always allowed (viewSummary)
      if (aliased && permissions.has(aliased)) return true;
      // If we have permissions loaded and key not found, deny
      return false;
    }
    // Fallback to old hardcoded can() when permissions not loaded yet
    return can(user, actionKey);
  };

  return (
    <AuthContext.Provider value={{
      session, user, loading, signIn, signOut, profileError, retryProfile,
      can: (action) => can(user, action),
      canPerm,
      canSeeOrder: (order) => canSeeOrder(user, order),
      availableCompanies, activeCompanyId, activeRoleKey, permissions,
      switchCompany, authFetch,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);