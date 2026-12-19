export const CSV_COLUMNS = Object.freeze(["date", "region", "category", "product", "quantity", "unit_price"]);

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const PRICE_PATTERN = /^(0|[1-9]\d{0,8})(\.\d{1,2})?$/;
const QUANTITY_PATTERN = /^[1-9]\d{0,4}$/;
const MAX_TEXT = 60;
const MAX_QUANTITY = 10000;

export function normalizeHeader(cells) {
  return cells.map((cell, index) => {
    const text = String(cell ?? "");
    const withoutBom = index === 0 ? text.replace(/^\uFEFF/, "") : text;
    return withoutBom.trim().toLowerCase();
  });
}

export function validateHeader(cells) {
  const header = normalizeHeader(cells);
  if (header.length !== CSV_COLUMNS.length || header.some((name, index) => name !== CSV_COLUMNS[index])) {
    return { ok: false, message: `Header must be exactly: ${CSV_COLUMNS.join(",")}` };
  }
  return { ok: true };
}

function isRealDate(text) {
  const match = DATE_PATTERN.exec(text);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  if (year < 2000 || year > 2100) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function priceToCents(text) {
  const [whole, fraction = ""] = text.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

function checkText(value, field, errors) {
  if (value === "") errors.push({ field, message: `${field} is required` });
  else if (value.length > MAX_TEXT) errors.push({ field, message: `${field} must be at most ${MAX_TEXT} characters` });
}

export function validateRow(cells) {
  if (!Array.isArray(cells) || cells.length !== CSV_COLUMNS.length) {
    return {
      ok: false,
      errors: [{ field: "row", message: `Expected ${CSV_COLUMNS.length} columns, got ${Array.isArray(cells) ? cells.length : 0}` }],
    };
  }

  const [date, region, category, product, quantity, unitPrice] = cells.map((cell) => String(cell ?? "").trim());
  const errors = [];

  if (!isRealDate(date)) errors.push({ field: "date", message: "date must be a real calendar date YYYY-MM-DD between 2000 and 2100" });
  checkText(region, "region", errors);
  checkText(category, "category", errors);
  checkText(product, "product", errors);

  if (!QUANTITY_PATTERN.test(quantity) || Number(quantity) > MAX_QUANTITY) {
    errors.push({ field: "quantity", message: `quantity must be an integer between 1 and ${MAX_QUANTITY}` });
  }

  const priceOk = PRICE_PATTERN.test(unitPrice) && priceToCents(unitPrice) > 0;
  if (!priceOk) errors.push({ field: "unit_price", message: "unit_price must be a positive amount with at most 2 decimals" });

  if (errors.length > 0) return { ok: false, errors };

  const unitPriceCents = priceToCents(unitPrice);
  const quantityValue = Number(quantity);
  return {
    ok: true,
    record: {
      saleDate: date,
      region,
      category,
      product,
      quantity: quantityValue,
      unitPriceCents,
      amountCents: unitPriceCents * quantityValue,
    },
  };
}
