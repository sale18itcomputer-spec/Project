/** Invisible characters that come along when a number is pasted from a chat or a web page. */
const HIDDEN = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

/** One Cambodian number as "(+855) 12 345 678". Several, separated by | or /, are each written that way. Anything else is only tidied up. */
export function formatPhone(raw?: string | null): string {
    const clean = String(raw ?? '').replace(HIDDEN, '').replace(/\s+/g, ' ').trim();
    const one = (text: string): string | null => {
        if (/[^\d\s()+.\-]/.test(text)) return null;
        const digits = text.replace(/\D/g, '');
        const local = digits.startsWith('855') ? digits.slice(3).replace(/^0/, '') : digits.startsWith('0') ? digits.slice(1) : '';
        return local.length === 8 || local.length === 9 ? `(+855) ${local.slice(0, 2)} ${local.slice(2, 5)} ${local.slice(5)}` : null;
    };
    const parts = clean.split(/\s*[|/]\s*/).filter(Boolean).map(one);
    return parts.length && parts.every(Boolean) ? parts.join(' | ') : /^[()+\s]*(855)?[()+\s]*$/.test(clean) ? '' : clean;
}
