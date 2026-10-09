/** OAuth query values and voucher codes must never appear in request logs. */
export function requestPathForLogs(url: string): string {
  return url.split('?')[0]!.replace(/(\/(?:vouchers|check-in)\/)[^/]+/gi, '$1[redacted]');
}
