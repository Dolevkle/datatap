export const START = Date.parse("2026-01-01T00:00:00Z");

const TOUCHED_START = Date.parse("2026-06-01T00:00:00Z");

const RETIRED_START = Date.parse("2026-07-01T00:00:00Z");

const REVIVED_START = Date.parse("2026-08-01T00:00:00Z");

const MINUTE = 60_000;

const HOUR = 60 * MINUTE;

const flat = (id: number, touched: number, spreadHours: number) => {
  const isTouched = id <= touched;
  const updatedAt = isTouched
    ? TOUCHED_START + id * MINUTE
    : spreadHours > 0
      ? START + (id - 1) * spreadHours * HOUR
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

export const order = (id: number, touched: number, spreadHours: number, retired = 0, revived = 0) =>
  id <= revived
    ? {
        ...flat(id, 0, spreadHours),
        status: "reopened",
        deleted: false,
        updated_at: new Date(REVIVED_START + id * MINUTE).toISOString(),
      }
    : id <= retired
      ? {
          ...flat(id, 0, spreadHours),
          status: "deleted",
          deleted: true,
          updated_at: new Date(RETIRED_START + id * MINUTE).toISOString(),
        }
      : flat(id, touched, spreadHours);

export const customers = [1, 2, 3, 4, 5].map((id) => ({
  id,
  name: `Customer ${id}`,
  address: { city: id % 2 === 0 ? "Haifa" : "Tel Aviv", zip: `${id}0000` },
}));

export const NOTES_PER_CUSTOMER = 3;

export const NOTES_PAGE_SIZE = 2;

export const NOTES_PATH = /^\/customers\/(\d+)\/notes$/;

export const note = (customer: number, position: number) => {
  const id = customer * 100 + position;
  const updatedAt =
    position <= NOTES_PER_CUSTOMER
      ? START + (position - 1) * MINUTE
      : TOUCHED_START + ((position - NOTES_PER_CUSTOMER - 1) * 10 + customer) * MINUTE;

  return { id, body: `note ${id}`, updated_at: new Date(updatedAt).toISOString() };
};
