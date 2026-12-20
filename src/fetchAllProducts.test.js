// Inventory / Submit PO used to ask once for limit=999 and silently lost every product after the 999th.
import { fetchAllProducts } from "./fetchAllProducts";

const server = (total) => jest.fn(async (url) => {
  const u = new URL(url, "http://x");
  const limit = Number(u.searchParams.get("limit")), page = Number(u.searchParams.get("page"));
  const all = Array.from({ length: total }, (_, i) => ({ id: `p${i}` }));
  return { json: async () => ({ products: all.slice((page - 1) * limit, page * limit), total }) };
});

test("reads every page until all products are in (1,234 products, 500 a page → 3 requests)", async () => {
  const f = server(1234);
  const rows = await fetchAllProducts(f, "http://x/products?company_id=c1&is_active=true");
  expect(rows).toHaveLength(1234);
  expect(new Set(rows.map(r => r.id)).size).toBe(1234);
  expect(f).toHaveBeenCalledTimes(3);
  expect(f.mock.calls[0][0]).toBe("http://x/products?company_id=c1&is_active=true&limit=500&page=1");
});
test("a small catalogue is one request", async () => {
  const f = server(12);
  expect(await fetchAllProducts(f, "http://x/products?company_id=c1")).toHaveLength(12);
  expect(f).toHaveBeenCalledTimes(1);
});
test("an exact multiple of the page size stops on the total", async () => {
  const f = server(1000);
  expect(await fetchAllProducts(f, "http://x/products")).toHaveLength(1000);
  expect(f).toHaveBeenCalledTimes(2);
});
