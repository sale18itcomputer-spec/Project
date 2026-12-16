/**
 * The choices offered wherever a payment term, brand or category is entered. The database puts
 * anything that still arrives in another spelling ("Net 30", "asus") into the same form.
 */
export const PAYMENT_TERMS: readonly string[] = [
    'COD',
    'Credit 7days',
    'Credit 14days',
    'Credit 21days',
    'Credit 30days',
    'Credit 14days after delivery',
    'Credit 30days after delivery',
];

/** The list, plus the customer's own term when it is a special one. */
export const paymentTermOptions = (current?: string | null): string[] =>
    !current || PAYMENT_TERMS.includes(current) ? [...PAYMENT_TERMS] : [current, ...PAYMENT_TERMS];

export const CATEGORIES: readonly string[] = [
    'Laptops & Notebooks',
    'Desktops & All-In-Ones',
    'Monitors & Displays',
    'Components & Parts',
    'Accessories',
    'Other Accessories',
    'Printers & Scanners',
    'Projectors & Accessories',
    'Networking & Connectivity',
    'Power Backup (UPS)',
    'Security & Access Control',
    'Software & Licenses',
    'Other',
];

/** Every brand in the pricelist, A to Z. A brand that is new can still be typed. */
export const brandOptions = (pricelist: { Brand?: string | null }[] | null | undefined): string[] =>
    [...new Set((pricelist ?? []).map(p => (p.Brand ?? '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
