// The message logger's table primitives, shared with scan history.
export function createLogTable(headers) {
  const container = document.createElement("div");
  container.style.cssText = "flex: 1; overflow-y: auto; padding: 0;";
  const table = document.createElement("table");
  table.className = "instafn-log-table";
  table.style.cssText = `
    width: 100%;
    border-collapse: collapse;
    font-family: var(--font-family-system);
    table-layout: auto;
  `;
  const thead = document.createElement("thead");
  thead.style.cssText = `
    position: sticky;
    top: 0;
    background: rgb(var(--ig-elevated-background));
    z-index: 10;
  `;
  const headerRow = document.createElement("tr");
  headerRow.style.borderBottom = "1px solid rgba(var(--ig-primary-text), 0.08)";
  headers.forEach((text, index) => {
    const cell = document.createElement("th");
    cell.textContent = text;
    cell.style.cssText = `
      padding: 10px 16px;
      text-align: ${index === headers.length - 1 ? "center" : "left"};
      vertical-align: middle;
      font-weight: var(--font-weight-system-semibold);
      font-size: var(--system-12-font-size);
      color: rgb(var(--ig-secondary-text));
      white-space: nowrap;
      font-family: var(--font-family-system);
    `;
    headerRow.appendChild(cell);
  });
  thead.appendChild(headerRow);
  const tbody = document.createElement("tbody");
  table.append(thead, tbody);
  container.appendChild(table);
  return { container, table, tbody };
}

export function createLogRow() {
  const row = document.createElement("tr");
  row.style.cssText = `
    border-bottom: 1px solid rgba(var(--ig-primary-text), 0.06);
    transition: background 0.15s;
  `;
  row.addEventListener("mouseenter", () => { row.style.background = "rgba(var(--ig-hover-overlay, var(--ig-primary-text), 0.1))"; });
  row.addEventListener("mouseleave", () => { row.style.background = "transparent"; });
  return row;
}

export function createLogCell({ secondary = false, nowrap = false, minWidth } = {}) {
  const cell = document.createElement("td");
  cell.style.cssText = `
    padding: 11px 16px;
    font-size: var(--system-13-font-size);
    line-height: 1.4;
    color: rgb(var(${secondary ? "--ig-secondary-text" : "--ig-primary-text"}));
    font-family: var(--font-family-system);
    vertical-align: top;
  `;
  if (nowrap) cell.style.whiteSpace = "nowrap";
  if (minWidth) cell.style.minWidth = minWidth;
  return cell;
}

export function createLogAction(label) {
  const cell = document.createElement("td");
  cell.style.cssText = `
    padding: 6px 10px;
    text-align: right;
    vertical-align: top;
    white-space: nowrap;
    width: 1%;
  `;
  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.style.cssText = `
    background: transparent;
    color: rgb(var(--ig-secondary-text));
    border: none;
    border-radius: 50%;
    padding: 6px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: all 0.2s;
    width: 28px;
    height: 28px;
  `;
  button.addEventListener("mouseover", () => {
    button.style.background = "rgba(var(--ig-primary-text), 0.1)";
    button.style.color = "rgb(var(--ig-primary-text))";
  });
  button.addEventListener("mouseout", () => {
    button.style.background = "transparent";
    button.style.color = "rgb(var(--ig-secondary-text))";
  });
  cell.appendChild(button);
  return { cell, button };
}

export function createLogEmptyRow(columnCount, message) {
  const row = document.createElement("tr");
  const cell = document.createElement("td");
  cell.colSpan = columnCount;
  cell.textContent = message;
  cell.style.cssText = `
    padding: 40px;
    text-align: center;
    color: rgb(var(--ig-secondary-text));
    font-size: var(--system-14-font-size);
    font-family: var(--font-family-system);
  `;
  row.appendChild(cell);
  return row;
}

export function formatLogTimestamp(timestamp) {
  if (!timestamp) return "Unknown";
  const ts = parseInt(timestamp);
  if (isNaN(ts)) return "Invalid";
  const date = new Date(ts);
  const datePart = date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  const timePart = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return `${datePart} · ${timePart}`;
}
