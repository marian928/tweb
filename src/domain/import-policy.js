export const DEFAULT_ERROR_BUDGET = 0.1;

export function evaluateImport({ totalRows, invalidRows, errorBudget = DEFAULT_ERROR_BUDGET }) {
  if (!Number.isInteger(totalRows) || totalRows < 0) throw new TypeError("totalRows must be a non-negative integer");
  if (!Number.isInteger(invalidRows) || invalidRows < 0 || invalidRows > totalRows) {
    throw new TypeError("invalidRows must be an integer between 0 and totalRows");
  }
  if (!(errorBudget >= 0 && errorBudget <= 1)) throw new TypeError("errorBudget must be between 0 and 1");

  if (totalRows === 0) {
    return { outcome: "failed", code: "empty_file", message: "The file contains no data rows" };
  }
  const ratio = invalidRows / totalRows;
  if (ratio > errorBudget) {
    return {
      outcome: "failed",
      code: "error_budget_exceeded",
      message: `${invalidRows} of ${totalRows} rows are invalid (${(ratio * 100).toFixed(1)}%), above the ${(errorBudget * 100).toFixed(0)}% budget`,
    };
  }
  return { outcome: "completed", code: invalidRows === 0 ? "clean" : "completed_with_rejected_rows", message: null };
}
