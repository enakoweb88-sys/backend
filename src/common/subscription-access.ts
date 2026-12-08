export function canReadSubscriptionReceipts(role: string): boolean {
  return ['CEO', 'MANAGER', 'CTO'].includes(role);
}
