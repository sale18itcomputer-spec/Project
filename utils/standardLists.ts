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

/** A vendor's term can be a bare number of days ("14"). Written the way the documents write it. */
export const toPaymentTerm = (raw?: string | null): string => {
    const text = String(raw ?? '').trim();
    const days = /^(?:net |credit )?(\d+) ?(?:days?)?$/i.exec(text)?.[1];
    return days ? (Number(days) ? `Credit ${Number(days)}days` : 'COD') : text;
};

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
