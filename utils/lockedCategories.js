// Categories managed automatically by the system.
//
// "Security Deposit" receipts are generated when a tenant deposit is collected
// and "Security Deposit Refund" payments are generated when a contract is
// terminated. Both are tightly linked to the contract deposit ledger, so they
// must never be edited, deleted or re-categorised by hand.

export const LOCKED_CATEGORY_NAMES = ['Security Deposit', 'Security Deposit Refund'];

export const LOCKED_CATEGORY_MESSAGE =
    'Security deposit entries are managed automatically and cannot be edited or deleted.';

// Case/whitespace insensitive match on the category name
export const isLockedCategoryName = (name) => {
    if (!name || typeof name !== 'string') return false;
    const normalized = name.trim().toLowerCase();
    return LOCKED_CATEGORY_NAMES.some((locked) => locked.toLowerCase() === normalized);
};

// Resolves a category reference (id or populated doc) to its name
export const getCategoryName = (category) => {
    if (!category) return null;
    if (typeof category === 'string') return null;
    if (category.name) return category.name;
    return null;
};
