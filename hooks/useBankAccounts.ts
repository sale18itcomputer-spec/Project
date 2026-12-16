import { useEffect, useState } from 'react';
import { ChartOfAccount } from '../types';
import { fetchChartOfAccounts } from '../services/accountingApi';

/** The cash and bank accounts money can land in: no summary accounts, no hidden ones. */
export function useBankAccounts(enabled = true): ChartOfAccount[] {
    const [accounts, setAccounts] = useState<ChartOfAccount[]>([]);
    useEffect(() => {
        if (!enabled) return;
        let alive = true;
        fetchChartOfAccounts()
            .then(all => {
                const parents = new Set(all.map(a => a.parent_account_number).filter(Boolean) as string[]);
                if (alive) setAccounts(all
                    .filter(a => a.account_type === 'Bank' && !parents.has(a.account_number) && !a.is_hidden)
                    .sort((a, b) => a.account_number.localeCompare(b.account_number)));
            })
            .catch(() => { /* stays empty; the form then says the accounts are still loading */ });
        return () => { alive = false; };
    }, [enabled]);
    return accounts;
}
