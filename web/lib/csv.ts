/**
 * One CSV cell: quoted, with quotes doubled. Text that a spreadsheet would run as a formula (=, +, @, a tab or a return
 * first, or a minus not starting a number) gets a leading apostrophe; meeting summaries are written by the agents.
 */
export function csvCell(value: string): string {
  const risky = /^[=+@\t\r]/.test(value) || (/^-/.test(value) && !/^-[\d.]/.test(value));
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
