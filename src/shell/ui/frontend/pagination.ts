export function listTotal(response: Response): number {
  const value = response.headers.get('X-Total-Count');
  if (value === null || !/^\d+$/.test(value)) throw new Error('Invalid list total');
  const total = Number(value);
  if (!Number.isSafeInteger(total)) throw new Error('Invalid list total');
  return total;
}

export function listRange(template: string, offset: number, length: number, total: number): string {
  return template.replace('{start}', String(length ? offset + 1 : 0))
    .replace('{end}', String(length ? offset + length : 0)).replace('{total}', String(total));
}
