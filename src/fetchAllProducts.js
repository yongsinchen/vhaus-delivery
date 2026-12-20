// Every product of the company, page by page. GET /products is paged and
// Supabase answers at most 1,000 rows per request, so asking once for
// "limit=999" silently dropped everything after the 999th product (A→Z) from
// the Inventory page and the Submit PO supplier lookup.
// `fetcher(url)` returns a fetch Response (the page's own authorised fetch).
export async function fetchAllProducts(fetcher, baseUrl, { pageSize = 500, maxPages = 100 } = {}) {
  const sep = baseUrl.includes("?") ? "&" : "?";
  const all = [];
  for (let page = 1; page <= maxPages; page++) {
    const res = await fetcher(`${baseUrl}${sep}limit=${pageSize}&page=${page}`);
    const d = await res.json();
    const rows = d.products || [];
    all.push(...rows);
    if (rows.length < pageSize || (d.total && all.length >= d.total)) break;
  }
  return all;
}
