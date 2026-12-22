import React from 'react';
import { AlertTriangle } from 'lucide-react';

/** Things worth checking before a form is saved. They do not stop it. */
const FormWarnings: React.FC<{ messages: string[] }> = ({ messages }) => messages.length === 0 ? null : (
    <div role="status" className="col-span-full rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm text-amber-800 dark:text-amber-300">
        <p className="mb-1.5 flex items-center gap-2 font-semibold"><AlertTriangle size={16} aria-hidden="true" /> Check before saving</p>
        <ul className="list-disc space-y-1 pl-6">{messages.map(m => <li key={m}>{m}</li>)}</ul>
    </div>
);

export default FormWarnings;
