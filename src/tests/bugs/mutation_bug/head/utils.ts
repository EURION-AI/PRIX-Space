export function processItems(items: string[]): string[] {
  for (let i = 0; i < items.length; i++) {
    items[i] = items[i].toUpperCase()
  }
  return items
}
