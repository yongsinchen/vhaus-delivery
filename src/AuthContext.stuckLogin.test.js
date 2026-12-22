// "Sometimes stuck on the login page even though server and database are fine."
// Causes fixed in AuthContext: (1) ANY failed /auth/profile (server restarting, weak signal, 5xx) showed the login
// page although the session was valid; (2) signing in again was then IGNORED (same user id already "loaded"), so the
// login page hung on "Signing you in…"; (3) no time limit / no retry, and the profile load awaited supabase.auth from
// inside its own onAuthStateChange callback (can dead-lock the auth client).
import React from "react";
import { render, screen, waitFor, act } from "@testing-library/react";

const mockAuthCb = { current: null };
let mockSession = null;
let mockGetSessionCalls = 0;
jest.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    auth: {
      getSession: async () => { mockGetSessionCalls++; return { data: { session: mockSession } }; },
      onAuthStateChange: (cb) => { mockAuthCb.current = cb; return { data: { subscription: { unsubscribe() {} } } }; },
      signOut: async () => { mockSession = null; },
      signInWithPassword: async () => ({ error: null }),
    },
  }),
}));

import { AuthProvider, useAuth } from "./AuthContext";

const CID = "11111111-2222-3333-4444-555555555555";
const sess = (id = "u1") => ({ access_token: `tok-${id}`, user: { id, email: `${id}@test.local` } });
const profile = { id: "u1", role: "salesman", name: "Test", availableCompanies: [{ companyId: CID, companyName: "Co" }], activeCompanyId: CID, effectiveRole: "salesman", effectivePermissions: ["ORDERS_VIEW"] };

function Probe() {
  const a = useAuth();
  return (<><pre data-testid="out">{JSON.stringify({ loading: a.loading, user: !!a.user, profileError: a.profileError })}</pre>
    <button data-testid="retry" onClick={() => a.retryProfile()}>retry</button></>);
}
const out = () => JSON.parse(screen.getByTestId("out").textContent);

// answers: array consumed in order for /auth/profile: "down" = network error, number = HTTP status, "ok" = profile
function mockApi(answers) {
  const calls = [];
  global.fetch = jest.fn(async (url, opts = {}) => {
    const u = String(url);
    if (!u.includes("/auth/profile")) return { ok: false, status: 404, json: async () => ({}) };
    calls.push(opts.headers?.Authorization);
    const a = answers.length > 1 ? answers.shift() : answers[0];
    if (a === "down") throw new TypeError("Failed to fetch");
    if (typeof a === "number") return { ok: false, status: a, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => profile };
  });
  return calls;
}

let errs;
beforeEach(() => { localStorage.clear(); mockSession = sess(); mockGetSessionCalls = 0; errs = jest.spyOn(console, "error").mockImplementation(() => {}); jest.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { errs.mockRestore(); console.warn.mockRestore?.(); });

test("a one-off network failure is retried — the user gets in, no login page", async () => {
  const calls = mockApi(["down", "ok"]);
  render(<AuthProvider><Probe /></AuthProvider>);
  await waitFor(() => expect(out().user).toBe(true), { timeout: 4000 });
  expect(out().profileError).toBe(null);
  expect(calls).toHaveLength(2);
});

test("a server error (502 while restarting) is retried too", async () => {
  mockApi([502, "ok"]);
  render(<AuthProvider><Probe /></AuthProvider>);
  await waitFor(() => expect(out().user).toBe(true), { timeout: 4000 });
});

test("server still unreachable after the retries → 'can't reach server' (Retry), NOT the login page; Retry recovers", async () => {
  const calls = mockApi(["down", "down", "down", "ok"]);
  render(<AuthProvider><Probe /></AuthProvider>);
  await waitFor(() => expect(out().loading).toBe(false), { timeout: 8000 });
  expect(out()).toEqual({ loading: false, user: false, profileError: "Can't reach the PulseOS server right now." });
  expect(calls).toHaveLength(3); // first try + 2 retries
  await act(async () => { screen.getByTestId("retry").click(); });
  await waitFor(() => expect(out().user).toBe(true));
  expect(out().profileError).toBe(null);
}, 15000);

test("after a failed load, signing in again (same user) LOADS the profile — it used to be ignored", async () => {
  mockApi(["down", "down", "down", "ok"]);
  render(<AuthProvider><Probe /></AuthProvider>);
  await waitFor(() => expect(out().profileError).not.toBe(null), { timeout: 8000 });
  await act(async () => { mockAuthCb.current("SIGNED_IN", sess()); await new Promise(r => setTimeout(r, 20)); });
  await waitFor(() => expect(out().user).toBe(true));
}, 15000);

test("a real 401 (session not accepted) still goes to the login page, no Retry screen", async () => {
  mockApi([401]);
  render(<AuthProvider><Probe /></AuthProvider>);
  await waitFor(() => expect(out().loading).toBe(false));
  expect(out()).toEqual({ loading: false, user: false, profileError: null });
});

test("the auth callback never awaits supabase.auth itself — it uses the session's own token, after the callback returns", async () => {
  mockSession = null;                       // boot logged out
  const calls = mockApi(["ok"]);
  render(<AuthProvider><Probe /></AuthProvider>);
  await waitFor(() => expect(out().loading).toBe(false));
  const before = mockGetSessionCalls;
  let returned = false;
  act(() => { mockAuthCb.current("SIGNED_IN", sess()); returned = true; });
  expect(returned).toBe(true);
  expect(global.fetch).not.toHaveBeenCalled(); // deferred: nothing ran inside the callback
  await waitFor(() => expect(out().user).toBe(true));
  expect(mockGetSessionCalls).toBe(before);   // no supabase.auth call from the callback path
  expect(calls).toEqual(["Bearer tok-u1"]);
});
