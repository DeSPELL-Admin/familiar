/**
 * One CSV cell: quoted, with quotes doubled. Text that a spreadsheet would run as a formula (-, =, +, @ first, also
 * after leading spaces, or a tab, return or line feed first) gets a leading apostrophe, unless the whole cell is a plain
 * number such as "-0.21%"; meeting summaries are written by the agents.
 */
export function csvCell(value: string): string {
  const plainNumber = /^-?\d+(\.\d+)?%?$/.test(value);
  const risky = !plainNumber && (/^\s*[-=+@]/.test(value) || /^[\t\r\n]/.test(value));
  return `"${(risky ? `'${value}` : value).replace(/"/g, '""')}"`;
}

/** Rows to CSV text, header first, lines ending in CRLF as RFC 4180 asks. */
export function csvText(rows: readonly (readonly string[])[]): string {
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
}

/** Has the browser save `text` as a CSV file named `name`. */
export function downloadCsv(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Some browsers start the download after the click returns: free the blob a moment later.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
