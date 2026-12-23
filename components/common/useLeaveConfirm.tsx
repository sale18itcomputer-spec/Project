import React, { useState } from 'react';
import ConfirmationModal from '../modals/ConfirmationModal';

/** Back for a form that is a page of its own: asks first when it has unsaved work. Render `dialog` in the form. */
export function useLeaveConfirm(dirty: boolean, onLeave: () => void) {
    const [asking, setAsking] = useState(false);
    return {
        leave: () => { if (dirty) setAsking(true); else onLeave(); },
        dialog: (
            <ConfirmationModal
                isOpen={asking}
                onClose={() => setAsking(false)}
                onConfirm={onLeave}
                title="Leave without saving?"
                confirmText="Leave without saving"
                cancelText="Keep editing"
                variant="warning"
            >
                This form has work that is not saved. If you leave now, that work is lost.
            </ConfirmationModal>
        ),
    };
}
