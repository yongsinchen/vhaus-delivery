// "Deposit cannot exceed total (RM 434.91)" on a fully-paid RM 434.91 order (399 + 9% GST): the form compared
// 434.91 > 399 + 35.91, and 399 + 35.91 is 434.90999999999997 in floating point.
jest.mock("./AuthContext", () => ({ useAuth: () => ({}), supabase: { auth: { getSession: async () => ({ data: { session: null } }) } } }));
const { moneyExceeds } = require("./OrdersPage");

test("a deposit equal to the total never 'exceeds' it, whatever float noise the total carries", () => {
  expect(399 + 35.91).not.toBe(434.91);            // the float noise itself
  expect(moneyExceeds(434.91, 399 + 35.91)).toBe(false);
  expect(moneyExceeds("434.91", 434.90999999999997)).toBe(false);
  expect(moneyExceeds(0.3, 0.1 + 0.2)).toBe(false);
});
test("a real overpayment by even one cent is still caught", () => {
  expect(moneyExceeds(434.92, 399 + 35.91)).toBe(true);
  expect(moneyExceeds(100.01, 100)).toBe(true);
  expect(moneyExceeds(100, 100.01)).toBe(false);
});
test("blank values count as zero", () => {
  expect(moneyExceeds("", 0)).toBe(false);
  expect(moneyExceeds(5, "")).toBe(true);
});
