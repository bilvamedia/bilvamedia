export class MarketplaceError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "MarketplaceError";
  }
}
