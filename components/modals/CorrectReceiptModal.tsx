'use client';

import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRightLeft, Ban, X } from 'lucide-react';
import { Receipt } from '../../types';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../../contexts/ToastContext';
import { useBankAccounts } from '../../hooks/useBankAccounts';
import { cancelReceipt, changeReceiptAccount, readRecordedPayment, RecordedPayment } from '../../services/correctReceipt';
import { newTicket } from '../../services/saveAll';
import { formatCurrencySmartly } from '../../utils/formatters';
import { toYmd } from '../../utils/time';
import { Z } from '../../lib/zIndex';

interface Props {
    receipt: Receipt;
    mode: 'account' | 'cancel';
    onClose: () => void;
    onDone: (changed: Partial<Receipt>) => void;
}

const FIELD = 'w-full bg-background border border-border rounded-md px-3 py-2 text-sm focus:ring-2 focus:ring-brand-500 transition';
const LABEL = 'text-[10px] uppercase font-bold text-muted-foreground tracking-wider mb-1 block';

/** Change the account a payment went into, or cancel the receipt. See services/correctReceipt.ts. */
const CorrectReceiptModal: React.FC<Props> = ({ receipt, mode, onClose, onDone }) => {
    const { currentUser } = useAuth();
    const { addToast } = useToast();
    const accounts = useBankAccounts(mode === 'account');
    const rvNo = receipt['RV No'], cancelling = mode === 'cancel';

    const [payment, setPayment] = useState<RecordedPayment | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [account, setAccount] = useState('');
    const [reason, setReason] = useState('');
    const [date, setDate] = useState(toYmd(new Date()));
    const [saving, setSaving] = useState(false);
    // Kept while this window is open, so pressing the button again cannot do it twice.
    const ticket = useRef(newTicket());

    useEffect(() => {
        let alive = true;
        readRecordedPayment(rvNo).then(p => {
            if (!alive) return;
            setPayment(p);
            if (!cancelling && !p.entry) setProblem('This receipt was settled with a credit memo: no money was received.');
            else if (!cancelling && !p.bankLine) setProblem(`This payment was not received in one single account. Correct ${p.entry!.entry_number} in Journal Entries.`);
            else if (cancelling && p.receipt.receipt_type === 'deposit') setProblem(`This is the deposit of ${p.receipt['Inv No']} and belongs to that invoice. It cannot be cancelled by itself.`);
        }).catch(e => { if (alive) setProblem(e.message); });
        return () => { alive = false; };
    }, [rvNo, cancelling]);

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !saving) onClose(); };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [saving, onClose]);

    const from = payment?.bankLine?.account_number as string | undefined;
    const nameOf = (no?: string) => { const a = accounts.find(x => x.account_number === no); return a ? `${a.account_number} · ${a.account_name}` : no ?? ''; };
    const ready = !!payment && !problem && !saving && (cancelling ? !!reason.trim() && !!date : !!account && account !== from);
    const amount = formatCurrencySmartly(Number(receipt.Amount) || 0, receipt.Currency === 'KHR' ? 'KHR' : 'USD');

    const submit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!ready) return;
        setSaving(true);
        try {
            const changed = cancelling
                ? await cancelReceipt({ ticket: ticket.current, rvNo, reason, date, createdBy: currentUser?.Name || 'system' })
                : await changeReceiptAccount({ ticket: ticket.current, rvNo, account });
            addToast(cancelling ? `${rvNo} cancelled. ${receipt['Inv No'] || 'The invoice'} is open again for ${amount}.` : `${rvNo} is now in ${nameOf(account)}`, 'success');
            onDone(changed);
        } catch (err: any) {
            addToast(`Nothing was changed: ${err.message}`, 'error');
            setSaving(false);
        }
    };

    return createPortal(
        <div style={{ zIndex: Z.MODAL }} className="fixed inset-0 flex justify-center items-center p-4" role="dialog" aria-modal="true" onClick={saving ? undefined : onClose}>
            <div className="absolute inset-0 bg-background/60 backdrop-blur-sm" />
            <form onSubmit={submit} onClick={e => e.stopPropagation()} className="relative bg-card rounded-xl shadow-2xl w-full max-w-md border border-border">
                <button type="button" aria-label="Close" onClick={onClose} disabled={saving} className="absolute top-4 right-4 text-muted-foreground hover:text-foreground p-1 rounded-md hover:bg-muted disabled:opacity-50"><X className="h-4 w-4" /></button>
                <div className="p-6 space-y-4">
                    <div className="flex items-start gap-3">
                        <div className={`flex items-center justify-center h-10 w-10 rounded-full ${cancelling ? 'bg-rose-500/10 text-rose-600' : 'bg-brand-500/10 text-brand-600'}`}>
                            {cancelling ? <Ban className="h-5 w-5" /> : <ArrowRightLeft className="h-5 w-5" />}
                        </div>
                        <div>
                            <h2 className="text-lg font-bold text-foreground">{cancelling ? 'Cancel Receipt' : 'Change Account'}</h2>
                            <p className="text-xs text-muted-foreground">{rvNo} · {amount} · {receipt['Company Name']}</p>
                        </div>
                    </div>

                    {problem ? (
                        <p className="text-sm text-rose-700 dark:text-rose-400 bg-rose-500/10 border border-rose-500/20 rounded-md px-3 py-2">{problem}</p>
                    ) : cancelling ? <>
                        <p className="text-xs text-muted-foreground">
                            For money that was given back, or a payment recorded by mistake. {payment && !payment.entry ? `The credit ${payment.receipt.credit_memo_no} can be used again` : 'Its journal entry is reversed'} and {receipt['Inv No'] || 'the invoice'} is open again for {amount}. The receipt keeps its number. If only the account is wrong, use Change Account instead.
                        </p>
                        <div>
                            <label className={LABEL}>Reason <span className="text-rose-500">*</span></label>
                            <input type="text" value={reason} onChange={e => setReason(e.target.value)} disabled={saving} placeholder="e.g. Recorded twice" className={FIELD} />
                        </div>
                        <div>
                            <label className={LABEL}>Date <span className="text-rose-500">*</span></label>
                            <input type="date" value={date} onChange={e => setDate(e.target.value)} disabled={saving} className={FIELD} />
                        </div>
                    </> : <>
                        <p className="text-xs text-muted-foreground">Now in <strong className="text-foreground">{payment ? nameOf(from) : '…'}</strong>. Only the account changes; the invoice and stock stay as they are.</p>
                        <div>
                            <label className={LABEL}>The money went into <span className="text-rose-500">*</span></label>
                            <select value={account} onChange={e => setAccount(e.target.value)} disabled={saving || !payment} className={FIELD}>
                                <option value="" disabled>Choose the right account…</option>
                                {accounts.filter(a => a.account_number !== from).map(a => <option key={a.account_number} value={a.account_number}>{a.account_number} · {a.account_name}</option>)}
                            </select>
                        </div>
                    </>}

                    {!problem && !!payment?.movedOn.length && (
                        <p className="text-xs text-amber-700 dark:text-amber-400 bg-amber-500/10 border border-amber-500/20 rounded-md px-3 py-2">
                            {payment.movedOn.map(m => m.entry_number).join(', ')} later moved this money on from {from}. Correct that entry too.
                        </p>
                    )}
                </div>
                <div className="flex items-center justify-end gap-2 px-6 py-4 bg-muted/30 border-t border-border rounded-b-xl">
                    <button type="button" onClick={onClose} disabled={saving} className="px-4 py-2 text-sm font-semibold text-muted-foreground hover:text-foreground disabled:opacity-50">Close</button>
                    {!problem && <button type="submit" disabled={!ready} className={`px-4 py-2 text-sm font-bold rounded-md shadow-sm disabled:opacity-50 disabled:cursor-not-allowed ${cancelling ? 'bg-rose-600 text-white hover:bg-rose-700' : 'bg-primary text-primary-foreground hover:brightness-110'}`}>
                        {saving ? 'Saving…' : cancelling ? 'Cancel Receipt' : 'Change Account'}
                    </button>}
                </div>
            </form>
        </div>,
        document.body,
    );
};

export default CorrectReceiptModal;
