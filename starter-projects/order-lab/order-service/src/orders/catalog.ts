// Prices are kept in USD. Orders are charged in the customer's currency.
export const CATALOG: Record<string, { name: string; priceUsd: number }> = {
  'TSHIRT-001': { name: 'Basic crew T-shirt', priceUsd: 8.5 },
  'DENIM-002': { name: 'Slim-fit denim', priceUsd: 24.0 },
  'HOODIE-003': { name: 'Limited drop hoodie', priceUsd: 18.0 },
};
