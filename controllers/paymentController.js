import mongoose from 'mongoose';
import Payment from '../models/Payment.js';
import PaymentCategory from '../models/PaymentCategory.js';
import SystemSettings from '../models/SystemSettings.js';
import Account from '../models/Account.js';
import AccountTransaction from '../models/AccountTransaction.js';
import PDFDocument from 'pdfkit';
import { sendPaymentAlert } from './settingsController.js';
import { isLockedCategoryName, LOCKED_CATEGORY_MESSAGE } from '../utils/lockedCategories.js';

// --- Categories ---

// Generate the next payment voucher number and persist the new counter.
// Shared by manual payments and system-generated payments (e.g. deposit refunds).
export const generatePaymentReceiptNo = async (session = null) => {
    const settingsQuery = session ? SystemSettings.findOne().session(session) : SystemSettings.findOne();
    let settings = await settingsQuery;
    if (!settings) settings = new SystemSettings({});
    if (!settings.paymentSettings) settings.paymentSettings = {};

    let { receiptPrefix = 'PA-', receiptCurrentNumber = 1, receiptSequenceLimit = 999 } = settings.paymentSettings;
    let receiptNo = '';
    let isUnique = false;

    while (!isUnique) {
        receiptNo = `${receiptPrefix}${String(receiptCurrentNumber).padStart(3, '0')}`;

        const existingQuery = session ? Payment.findOne({ receiptNo }).session(session) : Payment.findOne({ receiptNo });
        const existing = await existingQuery;
        if (!existing) {
            isUnique = true;
        } else {
            if (receiptCurrentNumber >= receiptSequenceLimit) {
                const prefixBase = receiptPrefix.replace(/-$/, '');
                const lastChar = prefixBase.slice(-1);
                const rest = prefixBase.slice(0, -1);
                let nextChar = String.fromCharCode(lastChar.charCodeAt(0) + 1);
                if (nextChar > 'Z') nextChar = 'A';
                receiptPrefix = `${rest}${nextChar}-`;
                receiptCurrentNumber = 1;
            } else {
                receiptCurrentNumber++;
            }
        }
    }

    let nextNum = receiptCurrentNumber + 1;
    let nextPrefix = receiptPrefix;

    if (nextNum > receiptSequenceLimit) {
        const prefixBase = receiptPrefix.replace(/-$/, '');
        const lastChar = prefixBase.slice(-1);
        const rest = prefixBase.slice(0, -1);
        let nextChar = String.fromCharCode(lastChar.charCodeAt(0) + 1);
        if (nextChar > 'Z') nextChar = 'A';
        nextPrefix = `${rest}${nextChar}-`;
        nextNum = 1;
    }

    settings.paymentSettings.receiptPrefix = nextPrefix;
    settings.paymentSettings.receiptCurrentNumber = nextNum;
    if (session) await settings.save({ session });
    else await settings.save();

    return receiptNo;
};

export const getPaymentCategories = async (req, res) => {
    try {
        const categories = await PaymentCategory.find({ status: 'ACTIVE' });
        res.json({ status: true, data: categories });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

export const createPaymentCategory = async (req, res) => {
    try {
        const { name, description } = req.body;

        // Check if category exists (even inactive)
        const existingCategory = await PaymentCategory.findOne({ name });

        if (existingCategory) {
            if (existingCategory.status === 'INACTIVE') {
                // Reactivate
                existingCategory.status = 'ACTIVE';
                existingCategory.description = description || existingCategory.description;
                await existingCategory.save();
                return res.status(200).json({ status: true, data: existingCategory, message: 'Category restored' });
            } else {
                return res.status(400).json({ status: false, message: 'Category already exists' });
            }
        }

        const category = await PaymentCategory.create({ name, description });
        res.status(201).json({ status: true, data: category });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

export const updatePaymentCategory = async (req, res) => {
    try {
        const { name, description } = req.body;
        const existing = await PaymentCategory.findById(req.params.id);
        if (!existing) return res.status(404).json({ status: false, message: 'Category not found' });

        // System managed categories cannot be renamed
        if (isLockedCategoryName(existing.name) || isLockedCategoryName(name)) {
            return res.status(403).json({ status: false, message: LOCKED_CATEGORY_MESSAGE });
        }

        const category = await PaymentCategory.findByIdAndUpdate(
            req.params.id,
            { name, description },
            { new: true }
        );
        res.json({ status: true, data: category });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

export const deletePaymentCategory = async (req, res) => {
    try {
        const existing = await PaymentCategory.findById(req.params.id);
        if (!existing) return res.status(404).json({ status: false, message: 'Category not found' });

        // System managed categories are always required by the deposit refund flow
        if (isLockedCategoryName(existing.name)) {
            return res.status(403).json({ status: false, message: LOCKED_CATEGORY_MESSAGE });
        }

        await PaymentCategory.findByIdAndUpdate(req.params.id, { status: 'INACTIVE' });
        res.json({ status: true, message: 'Category removed' });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

// --- Payments ---

export const getPayments = async (req, res) => {
    try {
        const { page = 1, limit = 20, search, status, category, from, to } = req.query;
        const query = {};

        if (search) {
            query.$or = [
                { receiptNo: { $regex: search, $options: 'i' } },
                { payee: { $regex: search, $options: 'i' } }
            ];
        }

        // Filter by status if provided (supports a single value or an array)
        if (status) {
            query.status = Array.isArray(status) ? { $in: status } : status;
        }

        // Category-wise filter from backend
        if (category && mongoose.isValidObjectId(category)) {
            query.category = category;
        }

        // Date-wise filter from backend (inclusive of the "to" day)
        if (from || to) {
            query.date = {};
            if (from) query.date.$gte = new Date(from);
            if (to) {
                const end = new Date(to);
                end.setDate(end.getDate() + 1);
                query.date.$lt = end;
            }
        }

        const count = await Payment.countDocuments(query);
        const payments = await Payment.find(query)
            .populate('category', 'name')
            .populate('account', 'name')
            .populate('createdBy', 'name')
            .sort({ date: -1, createdAt: -1 })
            .limit(limit * 1)
            .skip((page - 1) * limit);

        res.json({
            status: true,
            data: payments,
            totalPages: Math.ceil(count / limit),
            currentPage: Number(page),
            totalCount: count
        });

    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
}

// @desc    Export filtered payments as Excel (.xlsx)
// @route   POST /api/payments/export
export const exportPayments = async (req, res) => {
    try {
        const { search, category, status, from, to } = req.body || {};
        const query = {};

        if (search) {
            query.$or = [
                { receiptNo: { $regex: search, $options: 'i' } },
                { payee: { $regex: search, $options: 'i' } }
            ];
        }
        if (status) {
            query.status = Array.isArray(status) ? { $in: status } : status;
        }
        if (category && mongoose.isValidObjectId(category)) {
            query.category = category;
        }
        if (from || to) {
            query.date = {};
            if (from) query.date.$gte = new Date(from);
            if (to) {
                const end = new Date(to);
                end.setDate(end.getDate() + 1);
                query.date.$lt = end;
            }
        }

        const payments = await Payment.find(query)
            .populate('category', 'name')
            .populate('account', 'name')
            .sort({ date: -1, createdAt: -1 });

        const ExcelJS = (await import('exceljs')).default;
        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet('Payments');
        sheet.columns = [
            { header: 'Receipt No', key: 'receiptNo', width: 14 },
            { header: 'Date', key: 'date', width: 14 },
            { header: 'Payee', key: 'payee', width: 26 },
            { header: 'Contact', key: 'payeeContact', width: 16 },
            { header: 'Category', key: 'category', width: 18 },
            { header: 'Account', key: 'account', width: 18 },
            { header: 'Amount', key: 'amount', width: 14 },
            { header: 'Status', key: 'status', width: 12 }
        ];
        payments.forEach(p => sheet.addRow({
            receiptNo: p.receiptNo,
            date: new Date(p.date).toLocaleDateString('en-GB'),
            payee: typeof p.payee === 'string' ? p.payee : (p.payee?.name || ''),
            payeeContact: p.payeeContact || '',
            category: p.category?.name || '',
            account: p.account?.name || '',
            amount: p.amount,
            status: p.status
        }));
        sheet.getRow(1).font = { bold: true };

        const safe = `payments-${from || 'all'}-${to || 'all'}`.replace(/[^A-Za-z0-9 _-]/g, '') || 'payments';
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${safe}.xlsx"`);
        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};


export const getPaymentById = async (req, res) => {
    try {
        const payment = await Payment.findById(req.params.id)
            .populate('category', 'name')
            .populate('account', 'name');

        if (!payment) return res.status(404).json({ status: false, message: 'Payment not found' });

        res.json({ status: true, data: payment });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

export const createPayment = async (req, res) => {
    try {
        const { date, accountId, categoryId, payee, payeeContact, items, description, isPaid } = req.body;

        // 1. Calculate Total
        const totalAmount = items.reduce((sum, item) => sum + Number(item.amount), 0);

        if (totalAmount <= 0) {
            return res.status(400).json({ status: false, message: 'Total amount must be greater than 0' });
        }

        // 2. Determine payment status
        const paymentStatus = isPaid === true ? 'COMPLETED' : 'PENDING';

        // 3. Check Account
        // A COMPLETED payment is settled from an account.
        // A PENDING payment is a credit purchase (goods received on credit) - no account is involved yet.
        let account = null;
        if (paymentStatus === 'COMPLETED') {
            if (!accountId) {
                return res.status(400).json({ status: false, message: 'Account is required for a completed payment' });
            }
            account = await Account.findById(accountId);
            if (!account) {
                return res.status(404).json({ status: false, message: 'Account not found' });
            }
            if (account.balance < totalAmount) {
                return res.status(400).json({
                    status: false,
                    message: `Insufficient account balance (Available: ₹${account.balance}, Required: ₹${totalAmount})`
                });
            }
        } else if (accountId) {
            account = await Account.findById(accountId);
        }

        // 4. Voucher date keeps both the date and the time chosen by the user
        const voucherDate = date ? new Date(date) : new Date();
        const paidAt = paymentStatus === 'COMPLETED' ? voucherDate : null;

        // 5. Generate Receipt & Update Settings
        const receiptNo = await generatePaymentReceiptNo();

        // 6. Create Payment with status
        const payment = await Payment.create({
            receiptNo,
            date: voucherDate,
            paymentDate: voucherDate,
            account: account ? account._id : null,
            category: categoryId,
            payee,
            payeeContact,
            items,
            amount: totalAmount,
            totalAmount,
            description,
            notes: description,
            type: 'EXPENSE',
            status: paymentStatus,
            paidAt,
            createdBy: req.user._id
        });

        // 7. Only update account balance and create transaction if payment is completed
        if (paymentStatus === 'COMPLETED') {
            const session = await mongoose.startSession();
            try {
                session.startTransaction();
                account.balance -= totalAmount;
                await account.save({ session });

                await AccountTransaction.create([{
                    account: account._id,
                    relatedAccount: null,
                    payment: payment._id,
                    type: 'EXPENSE',
                    amount: totalAmount,
                    balanceAfter: account.balance,
                    date: voucherDate,
                    description: `Payment ${receiptNo} to ${payee}`
                }], { session });

                await session.commitTransaction();
            } catch (txnError) {
                await session.abortTransaction();
                throw txnError;
            } finally {
                session.endSession();
            }
        }

        await sendPaymentAlert(payment, 'CREATE');

        const statusMessage = paymentStatus === 'COMPLETED' 
            ? 'Payment created and completed successfully' 
            : 'Purchase recorded successfully (Pending - On Credit)';

        res.status(201).json({ status: true, data: payment, message: statusMessage });

    } catch (error) {
        console.error(error);
        res.status(500).json({ status: false, message: error.message });
    }
};

export const updatePayment = async (req, res) => {
    try {
        const { id } = req.params;
        const { date, accountId, categoryId, payee, payeeContact, items, description } = req.body;

        const payment = await Payment.findById(id);
        if (!payment) return res.status(404).json({ status: false, message: 'Payment not found' });

        if (payment.status === 'DELETED') {
            return res.status(400).json({ status: false, message: 'Cannot edit a deleted payment.' });
        }

        // Security deposit refunds are generated by the contract termination flow
        // and stay linked to the tenant deposit ledger - they cannot be edited.
        const currentCategory = await PaymentCategory.findById(payment.category);
        if (isLockedCategoryName(currentCategory?.name)) {
            return res.status(403).json({ status: false, message: LOCKED_CATEGORY_MESSAGE });
        }

        // A payment must not be moved into a system managed category either
        if (categoryId) {
            const targetCategory = await PaymentCategory.findById(categoryId);
            if (isLockedCategoryName(targetCategory?.name)) {
                return res.status(403).json({ status: false, message: LOCKED_CATEGORY_MESSAGE });
            }
        }

        const originalAmount = payment.amount;
        const originalAccountId = payment.account;
        const newTotalAmount = items.reduce((sum, item) => sum + Number(item.amount), 0);

        // Keep the exact date AND time supplied by the user
        let newDate = payment.date;
        if (date) {
            newDate = new Date(date);
            if (isNaN(newDate.getTime())) newDate = payment.date;
        }

        if (newTotalAmount <= 0) return res.status(400).json({ status: false, message: 'Total amount must be greater than 0' });

        // Handle Account & Financial Changes for COMPLETED payments
        if (payment.status === 'COMPLETED') {
            if (!accountId) {
                return res.status(400).json({ status: false, message: 'Account is required for a completed payment' });
            }
            if (String(originalAccountId) === String(accountId)) {
                const account = await Account.findById(originalAccountId);
                const resultingBalance = account.balance + originalAmount - newTotalAmount;

                if (resultingBalance < 0) {
                    return res.status(400).json({
                        status: false,
                        message: `Insufficient account balance (Available: ₹${account.balance}, Required extra: ₹${newTotalAmount - originalAmount})`
                    });
                }

                const session = await mongoose.startSession();
                try {
                    session.startTransaction();
                    account.balance = resultingBalance;
                    await account.save({ session });

                    await AccountTransaction.findOneAndUpdate(
                        { payment: payment._id },
                        {
                            amount: newTotalAmount,
                            date: newDate,
                            balanceAfter: account.balance,
                            description: `Payment ${payment.receiptNo} to ${payee}`
                        },
                        { session }
                    );

                    await session.commitTransaction();
                } catch (txnError) {
                    await session.abortTransaction();
                    throw txnError;
                } finally {
                    session.endSession();
                }
            } else {
                const oldAccount = await Account.findById(originalAccountId);
                const newAccount = await Account.findById(accountId);

                if (newAccount.balance < newTotalAmount) {
                    return res.status(400).json({
                        status: false,
                        message: `Insufficient balance in target account (Available: ₹${newAccount.balance}, Required: ₹${newTotalAmount})`
                    });
                }

                const session = await mongoose.startSession();
                try {
                    session.startTransaction();

                    oldAccount.balance += originalAmount;
                    await oldAccount.save({ session });

                    await AccountTransaction.findOneAndDelete(
                        { payment: payment._id },
                        { session }
                    );

                    newAccount.balance -= newTotalAmount;
                    await newAccount.save({ session });

                    await AccountTransaction.create([{
                        account: newAccount._id,
                        payment: payment._id,
                        type: 'EXPENSE',
                        amount: newTotalAmount,
                        balanceAfter: newAccount.balance,
                        date: newDate,
                        description: `Payment ${payment.receiptNo} to ${payee}`
                    }], { session });

                    await session.commitTransaction();
                } catch (txnError) {
                    await session.abortTransaction();
                    throw txnError;
                } finally {
                    session.endSession();
                }
            }
        }

        payment.date = newDate;
        payment.paymentDate = newDate;
        // A pending (credit purchase) voucher does not carry an account unless one is provided
        payment.account = accountId || (payment.status === 'PENDING' ? payment.account : null);
        payment.category = categoryId;
        payment.payee = payee;
        payment.payeeContact = payeeContact;
        payment.items = items;
        payment.amount = newTotalAmount;
        payment.description = description;
        payment.notes = description;

        await payment.save();

        await sendPaymentAlert(payment, 'UPDATE');

        res.json({ status: true, data: payment, message: 'Payment updated successfully' });

    } catch (error) {
        console.error(error);
        res.status(500).json({ status: false, message: error.message });
    }
};

export const markPaymentAsPaid = async (req, res) => {
    try {
        const { id } = req.params;
        const { date, accountId } = req.body;

        const payment = await Payment.findById(id);
        if (!payment) return res.status(404).json({ status: false, message: 'Payment not found' });

        if (payment.status === 'COMPLETED') {
            return res.status(400).json({ status: false, message: 'Payment is already completed' });
        }

        if (payment.status === 'DELETED') {
            return res.status(400).json({ status: false, message: 'Cannot complete a deleted payment' });
        }

        const account = await Account.findById(accountId || payment.account);
        if (!account) {
            return res.status(400).json({ status: false, message: 'Select the account that settles this payment' });
        }

        const paymentAmount = payment.amount;
        if (account.balance < paymentAmount) {
            return res.status(400).json({
                status: false,
                message: `Insufficient account balance (Available: ₹${account.balance}, Required: ₹${paymentAmount})`
            });
        }

        const paymentDate = date ? new Date(date) : new Date();

        const session = await mongoose.startSession();
        try {
            session.startTransaction();

            account.balance -= paymentAmount;
            await account.save({ session });

            await AccountTransaction.create([{
                account: account._id,
                relatedAccount: null,
                payment: payment._id,
                type: 'EXPENSE',
                amount: paymentAmount,
                balanceAfter: account.balance,
                date: paymentDate,
                description: `Payment ${payment.receiptNo} to ${payment.payee} (Marked as Paid)`
            }], { session });

            payment.status = 'COMPLETED';
            payment.paidAt = paymentDate;
            payment.account = account._id;
            if (date) {
                payment.date = paymentDate;
                payment.paymentDate = paymentDate;
            }
            await payment.save({ session });

            await session.commitTransaction();
        } catch (txnError) {
            await session.abortTransaction();
            throw txnError;
        } finally {
            session.endSession();
        }

        res.json({ 
            status: true, 
            data: payment, 
            message: 'Payment marked as completed successfully' 
        });

    } catch (error) {
        console.error(error);
        res.status(500).json({ status: false, message: error.message });
    }
};

// @desc    Revert a completed payment back to a pending credit purchase
// @route   PUT /api/payments/:id/revert-pending
export const revertPaymentToPending = async (req, res) => {
    try {
        const { id } = req.params;

        const payment = await Payment.findById(id);
        if (!payment) return res.status(404).json({ status: false, message: 'Payment not found' });

        if (payment.status === 'PENDING') {
            return res.status(400).json({ status: false, message: 'Payment is already pending' });
        }

        if (payment.status === 'DELETED') {
            return res.status(400).json({ status: false, message: 'Cannot update a deleted payment' });
        }

        const session = await mongoose.startSession();
        try {
            session.startTransaction();

            // Give the amount back to the account it was paid from
            if (payment.account) {
                const account = await Account.findById(payment.account);
                if (account) {
                    account.balance += payment.amount;
                    await account.save({ session });
                }
                await AccountTransaction.findOneAndDelete({ payment: payment._id }, { session });
            }

            payment.status = 'PENDING';
            payment.paidAt = null;
            payment.account = null;
            await payment.save({ session });

            await session.commitTransaction();
        } catch (txnError) {
            await session.abortTransaction();
            throw txnError;
        } finally {
            session.endSession();
        }

        res.json({
            status: true,
            data: payment,
            message: 'Payment reverted to pending (on credit)'
        });

    } catch (error) {
        console.error(error);
        res.status(500).json({ status: false, message: error.message });
    }
};

export const deletePayment = async (req, res) => {
    try {
        const { id } = req.params;

        const payment = await Payment.findById(id);
        if (!payment) return res.status(404).json({ status: false, message: 'Payment not found' });

        // Security deposit refunds cannot be deleted - the contract deposit
        // ledger depends on them.
        const paymentCategory = await PaymentCategory.findById(payment.category);
        if (isLockedCategoryName(paymentCategory?.name)) {
            return res.status(403).json({ status: false, message: LOCKED_CATEGORY_MESSAGE });
        }

        if (payment.status === 'COMPLETED') {
            const account = await Account.findById(payment.account);

            const session = await mongoose.startSession();
            try {
                session.startTransaction();

                account.balance += payment.amount;
                await account.save({ session });

                await AccountTransaction.findOneAndDelete(
                    { payment: payment._id },
                    { session }
                );

                payment.status = 'DELETED';
                payment.deletedAt = new Date();
                await payment.save({ session });

                await session.commitTransaction();
            } catch (txnError) {
                await session.abortTransaction();
                throw txnError;
            } finally {
                session.endSession();
            }
        } else {
            payment.status = 'DELETED';
            payment.deletedAt = new Date();
            await payment.save();
        }

        res.json({ 
            status: true, 
            message: 'Payment deleted successfully (transaction reversed)' 
        });

    } catch (error) {
        console.error(error);
        res.status(500).json({ status: false, message: error.message });
    }
};

// @desc    Download Payment Voucher PDF
// @route   GET /api/payments/:id/pdf
export const downloadPaymentPdf = async (req, res) => {
    try {
        const payment = await Payment.findById(req.params.id)
            .populate('category', 'name')
            .populate('account', 'name');

        if (!payment) return res.status(404).json({ status: false, message: 'Payment not found' });

        const doc = new PDFDocument({ size: 'A5', margin: 30 });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename=Voucher-${payment.receiptNo}.pdf`);
        doc.pipe(res);

        const PW = doc.page.width;
        const MG = 30;
        const CW = PW - MG * 2;
        let y = MG;

        const isCompleted = payment.status === 'COMPLETED';

        doc.font('Helvetica-Bold').fontSize(16).fillColor('#000')
            .text('VELLAP KHADIMUL ISLAM JAMA-ATH COMMITTEE', MG, y, { width: CW, align: 'center' });
        y += 22;

        doc.font('Helvetica').fontSize(9).fillColor('#555')
            .text('(VKJ) | Vellap, Thrikkaripur, Kerala 670307 | Ph: +91 9567234112', MG, y, { width: CW, align: 'center' });
        y += 14;

        doc.lineWidth(0.5).moveTo(MG, y).lineTo(PW - MG, y).strokeColor('#000').stroke();
        y += 14;

        doc.font('Helvetica-Bold').fontSize(15).fillColor('#000')
            .text(isCompleted ? 'PAYMENT VOUCHER' : 'PURCHASE VOUCHER (ON CREDIT)', MG, y, { width: CW, align: 'center' });
        y += 22;

        const L = 70;
        const LH = 14;
        doc.fontSize(9).fillColor('#000');
        doc.font('Helvetica-Bold').text('Voucher No:', MG, y, { width: L });
        doc.font('Helvetica').text(payment.receiptNo, MG + L, y);
        y += LH;

        doc.font('Helvetica-Bold').text(isCompleted ? 'Payment Date:' : 'Purchase Date:', MG, y, { width: L });
        doc.font('Helvetica').text(new Date(payment.date).toLocaleString('en-GB', {
            day: '2-digit', month: 'short', year: 'numeric',
            hour: '2-digit', minute: '2-digit', hour12: true
        }), MG + L, y);
        y += LH + 2;

        doc.font('Helvetica-Bold').text('Status:', MG, y, { width: L });
        doc.font('Helvetica').text(isCompleted ? 'Completed (Paid)' : 'Pending (On Credit)', MG + L, y);
        y += LH + 2;

        doc.lineWidth(0.5).moveTo(MG, y).lineTo(PW - MG, y).strokeColor('#ccc').stroke();
        y += 12;

        const lw = 60;
        doc.font('Helvetica-Bold').fontSize(9).fillColor('#000').text(isCompleted ? 'Paid To:' : 'Purchased From:', MG, y, { width: lw });
        doc.font('Helvetica').fontSize(9).text(payment.payee, MG + lw, y);
        y += LH;

        if (payment.payeeContact) {
            doc.font('Helvetica').fontSize(8).fillColor('#777').text(payment.payeeContact, MG + lw, y);
            y += 11;
        }

        if (isCompleted) {
            doc.font('Helvetica-Bold').fontSize(9).fillColor('#000').text('Paid From:', MG, y, { width: lw });
            doc.font('Helvetica').fontSize(9).text(payment.account?.name || '-', MG + lw, y);
            y += LH;
        } else {
            doc.font('Helvetica-Bold').fontSize(9).fillColor('#000').text('Settlement:', MG, y, { width: lw });
            doc.font('Helvetica').fontSize(9).fillColor('#444').text('On Credit - account selected on payment', MG + lw, y);
            y += LH;
        }

        doc.font('Helvetica-Bold').fontSize(9).fillColor('#000').text('Category:', MG, y, { width: lw });
        doc.font('Helvetica').fontSize(9).text(payment.category?.name || '-', MG + lw, y);
        y += LH;

        if (payment.description) {
            doc.font('Helvetica-Bold').fontSize(9).fillColor('#000').text(isCompleted ? 'Description:' : 'Notes / Terms:', MG, y, { width: lw });
            doc.font('Helvetica').fontSize(9).fillColor('#444').text(payment.description, MG + lw, y, { width: CW - lw });
            y += LH;
        }

        doc.lineWidth(0.5).moveTo(MG, y).lineTo(PW - MG, y).strokeColor('#ccc').stroke();
        y += 12;

        const tColX = [MG, MG + 18, MG + CW - 90];
        const tColW = [18, CW - 108, 90];

        doc.lineWidth(0.5).rect(MG, y, CW, 18).fillAndStroke('#000', '#000');
        doc.fillColor('#fff').font('Helvetica-Bold').fontSize(8);
        doc.text('#', tColX[0] + 5, y + 5, { width: tColW[0], align: 'center' });
        doc.text('Particulars', tColX[1] + 5, y + 5, { width: tColW[1] });
        doc.text('Amount', tColX[2] + 5, y + 5, { width: tColW[2] - 10, align: 'right' });
        y += 18;

        doc.font('Helvetica').fontSize(9).fillColor('#000');
        payment.items.forEach((item, i) => {
            doc.lineWidth(0.5).rect(MG, y, CW, 20).stroke('#eee');
            doc.text(String(i + 1), tColX[0] + 5, y + 5, { width: tColW[0], align: 'center' });
            doc.text(item.description, tColX[1] + 5, y + 5, { width: tColW[1] });
            doc.text('Rs. ' + Number(item.amount).toFixed(2), tColX[2] + 5, y + 5, { width: tColW[2] - 10, align: 'right' });
            y += 20;
        });

        doc.lineWidth(0.5).rect(MG, y, CW, 22).fillAndStroke('#f5f5f5', '#000');
        doc.fillColor('#000').font('Helvetica-Bold').fontSize(10);
        doc.text(isCompleted ? 'TOTAL' : 'AMOUNT PAYABLE', tColX[1] + 5, y + 5, { width: tColW[1] });
        doc.text('Rs. ' + Number(payment.amount).toFixed(2), tColX[2] + 5, y + 5, { width: tColW[2] - 10, align: 'right' });
        y += 30;

        doc.fontSize(8).fillColor('#888')
            .text('Generated: ' + new Date().toLocaleString('en-IN', {
                timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
                hour: '2-digit', minute: '2-digit', hour12: true
            }), MG, y, { width: CW, align: 'center' });

        doc.end();

    } catch (error) {
        console.error(error);
        if (!res.headersSent) res.status(500).json({ status: false, message: error.message });
    }
};
