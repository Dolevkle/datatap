export const START = Date.parse("2026-01-01T00:00:00Z");

const TOUCHED_START = Date.parse("2026-06-01T00:00:00Z");

const MINUTE = 60_000;

export const order = (id: number, touched: number) => {
  const isTouched = id <= touched;
  const updatedAt = isTouched
    ? TOUCHED_START + id * MINUTE
    : START + Math.floor((id - 1) / 2) * MINUTE;

  return {
    id,
    customer_id: (id % 5) + 1,
    status: isTouched ? "refunded" : "paid",
    total_cents: id * 137,
    items: [{ sku: `sku-${id % 7}`, quantity: (id % 3) + 1 }],
    updated_at: new Date(updatedAt).toISOString(),
  };
};

export const customers = [1, 2, 3, 4, 5].map((id) => ({
  id,
  name: `Customer ${id}`,
  address: { city: id % 2 === 0 ? "Haifa" : "Tel Aviv", zip: `${id}0000` },
}));
