export const PIN_STORAGE_KEY = 'limperial_local_pin';
export const UNLOCK_STORAGE_KEY = 'limperial_unlocked';
export const SETUP_PHASE_KEY = 'limperial_setup_phase';
export const OTP_EMAIL_KEY = 'limperial_otp_email';
export const TEMP_PIN_KEY = 'limperial_temp_pin';
/** What the server stores for a passcode: only that one exists. The code itself never leaves the device. */
export const PASSCODE_SET = 'set';

/** Sent when the passcode or the auto-lock time was changed. */
export const SECURITY_UPDATED_EVENT = 'security-settings-updated';

export const AUTO_LOCK_OPTIONS = [
    { label: 'Off', value: 'off', ms: Infinity },
    { label: '1 minute', value: '1m', ms: 60_000 },
    { label: '5 minutes', value: '5m', ms: 300_000 },
    { label: '1 hour', value: '1h', ms: 3_600_000 },
    { label: '5 hours', value: '5h', ms: 18_000_000 },
    { label: '1 day', value: '1d', ms: 86_400_000 },
];

/** How long without activity before the app locks. Anything unknown means the default hour, never "off". */
export function autoLockMs(value?: string | null): number {
    return AUTO_LOCK_OPTIONS.find(o => o.value === value)?.ms ?? 3_600_000;
}

export async function hashPin(pin: string): Promise<string> {
    const msgBuffer = new TextEncoder().encode(pin);
    const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}
