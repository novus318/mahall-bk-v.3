import mongoose from 'mongoose';
import axios from 'axios';
import Receipt from '../models/Receipt.js';
import ReceiptCategory from '../models/ReceiptCategory.js';
import RentDue from '../models/RentDue.js';
import SystemSettings from '../models/SystemSettings.js';
import Account from '../models/Account.js';
import AccountTransaction from '../models/AccountTransaction.js';
import PDFDocument from 'pdfkit';
import { isLockedCategoryName, LOCKED_CATEGORY_MESSAGE } from '../utils/lockedCategories.js';

// Normalise a filter value into a Date.
// - A bare "YYYY-MM-DD" is treated as a local calendar day boundary.
// - A full ISO timestamp (sent by the UI) is used exactly as-is.
const parseFilterDate = (value, endOfDay = false) => {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
        const [year, month, day] = value.split('-').map(Number);
        return endOfDay
            ? new Date(year, month - 1, day, 23, 59, 59, 999)
            : new Date(year, month - 1, day, 0, 0, 0, 0);
    }
    return new Date(value);
};

// A receipt date must always carry a time. When the client sends a bare
// calendar date (midnight), stamp it with the current time of day instead.
const withCurrentTimeIfDateOnly = (value) => {
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return new Date();
    if (parsed.getHours() === 0 && parsed.getMinutes() === 0 && parsed.getSeconds() === 0) {
        const now = new Date();
        parsed.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
    }
    return parsed;
};

// --- Categories ---

export const getReceiptCategories = async (req, res) => {
    try {
        const categories = await ReceiptCategory.find({ status: 'ACTIVE' });
        res.json({ status: true, data: categories });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

export const createReceiptCategory = async (req, res) => {
    try {
        const { name, description } = req.body;

        // Check if category exists (even inactive)
        const existingCategory = await ReceiptCategory.findOne({ name });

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

        const category = await ReceiptCategory.create({ name, description });
        res.status(201).json({ status: true, data: category });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

export const updateReceiptCategory = async (req, res) => {
    try {
        const { name, description } = req.body;
        const existing = await ReceiptCategory.findById(req.params.id);
        if (!existing) return res.status(404).json({ status: false, message: 'Category not found' });

        // System managed categories cannot be renamed
        if (isLockedCategoryName(existing.name) || isLockedCategoryName(name)) {
            return res.status(403).json({ status: false, message: LOCKED_CATEGORY_MESSAGE });
        }

        const category = await ReceiptCategory.findByIdAndUpdate(
            req.params.id,
            { name, description },
            { new: true }
        );
        res.json({ status: true, data: category });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

export const deleteReceiptCategory = async (req, res) => {
    try {
        const existing = await ReceiptCategory.findById(req.params.id);
        if (!existing) return res.status(404).json({ status: false, message: 'Category not found' });

        // System managed categories are always required by the deposit flow
        if (isLockedCategoryName(existing.name)) {
            return res.status(403).json({ status: false, message: LOCKED_CATEGORY_MESSAGE });
        }

        await ReceiptCategory.findByIdAndUpdate(req.params.id, { status: 'INACTIVE' });
        res.json({ status: true, message: 'Category removed' });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

// --- Receipts ---

export const getReceipts = async (req, res) => {
    try {
        const { page = 1, limit = 20, search, category, from, to } = req.query;
        const query = {};

        if (search) {
            query.$or = [
                { receiptNo: { $regex: search, $options: 'i' } },
                { payer: { $regex: search, $options: 'i' } }
            ];
        }

        // Category-wise filter from backend
        if (category && mongoose.isValidObjectId(category)) {
            query.category = category;
        }

        // Date-wise filter from backend (inclusive of the "to" day)
        if (from || to) {
            query.date = {};
            if (from) query.date.$gte = parseFilterDate(from);
            if (to) query.date.$lte = parseFilterDate(to, true);
        }

        const count = await Receipt.countDocuments(query);
        const receipts = await Receipt.find(query)
            .populate('category', 'name')
            .populate('account', 'name')
            .populate('createdBy', 'name')
            .sort({ date: -1, createdAt: -1 })
            .limit(limit * 1)
            .skip((page - 1) * limit);

        res.json({
            status: true,
            data: receipts,
            totalPages: Math.ceil(count / limit),
            currentPage: Number(page),
            totalCount: count
        });

    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
}

// @desc    Export filtered receipts as Excel (.xlsx)
// @route   POST /api/receipts/export
export const exportReceipts = async (req, res) => {
    try {
        const { search, category, from, to } = req.body || {};
        const query = {};

        if (search) {
            query.$or = [
                { receiptNo: { $regex: search, $options: 'i' } },
                { payer: { $regex: search, $options: 'i' } }
            ];
        }
        if (category && mongoose.isValidObjectId(category)) {
            query.category = category;
        }
        if (from || to) {
            query.date = {};
            if (from) query.date.$gte = parseFilterDate(from);
            if (to) query.date.$lte = parseFilterDate(to, true);
        }

        const receipts = await Receipt.find(query)
            .populate('category', 'name')
            .populate('account', 'name')
            .sort({ date: -1, createdAt: -1 });

        const ExcelJS = (await import('exceljs')).default;
        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet('Receipts');
        sheet.columns = [
            { header: 'Receipt No', key: 'receiptNo', width: 14 },
            { header: 'Date', key: 'date', width: 20 },
            { header: 'Received From', key: 'payer', width: 26 },
            { header: 'Contact', key: 'payerContact', width: 16 },
            { header: 'Category', key: 'category', width: 18 },
            { header: 'Account', key: 'account', width: 18 },
            { header: 'Amount', key: 'amount', width: 14 }
        ];
        receipts.forEach(r => sheet.addRow({
            receiptNo: r.receiptNo,
            date: new Date(r.date).toLocaleString('en-GB', {
                day: '2-digit', month: '2-digit', year: 'numeric',
                hour: '2-digit', minute: '2-digit', hour12: true
            }),
            payer: r.payer,
            payerContact: r.payerContact || '',
            category: r.category?.name || '',
            account: r.account?.name || '',
            amount: r.amount
        }));
        sheet.getRow(1).font = { bold: true };

        const safe = `receipts-${from || 'all'}-${to || 'all'}`.replace(/[^A-Za-z0-9 _-]/g, '') || 'receipts';
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${safe}.xlsx"`);
        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};


export const getReceiptById = async (req, res) => {
    try {
        const receipt = await Receipt.findById(req.params.id)
            .populate('category', 'name')
            .populate('account', 'name')
            .populate('createdBy', 'name'); // Useful for signature

        if (!receipt) return res.status(404).json({ status: false, message: 'Receipt not found' });

        res.json({ status: true, data: receipt });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

export const createReceipt = async (req, res) => {
    try {
        const { date, accountId, categoryId, payer, payerContact, items, description } = req.body; // Added payerContact

        // 1. Calculate Total
        const totalAmount = items.reduce((sum, item) => sum + Number(item.amount), 0);

        if (totalAmount <= 0) {
            return res.status(400).json({ status: false, message: 'Total amount must be greater than 0' });
        }

        // 2. Check Account
        const account = await Account.findById(accountId);
        if (!account) {
            return res.status(404).json({ status: false, message: 'Account not found' });
        }

        // 3. Generate Receipt Number
        let settings = await SystemSettings.findOne();
        if (!settings) settings = await SystemSettings.create({});
        if (!settings.incomeSettings) settings.incomeSettings = {};

        let { receiptPrefix = 'RC-', receiptCurrentNumber = 1, receiptSequenceLimit = 999 } = settings.incomeSettings;
        let receiptNo = '';
        let isUnique = false;

        while (!isUnique) {
            receiptNo = `${receiptPrefix}${String(receiptCurrentNumber).padStart(3, '0')}`;

            const existing = await Receipt.findOne({ receiptNo });
            if (!existing) {
                isUnique = true;
            } else {
                if (receiptCurrentNumber >= receiptSequenceLimit) {
                    const prefixBase = receiptPrefix.replace(/-$/, '');
                    let lastChar = prefixBase.slice(-1);
                    let rest = prefixBase.slice(0, -1);
                    let nextChar = String.fromCharCode(lastChar.charCodeAt(0) + 1);
                    if (nextChar > 'Z') nextChar = 'A';
                    receiptPrefix = `${rest}${nextChar}-`;
                    receiptCurrentNumber = 1;
                } else {
                    receiptCurrentNumber++;
                }
            }
        }

        // Save Next Number State
        let nextNum = receiptCurrentNumber + 1;
        let nextPrefix = receiptPrefix;

        if (nextNum > receiptSequenceLimit) {
            const prefixBase = receiptPrefix.replace(/-$/, '');
            let lastChar = prefixBase.slice(-1);
            let rest = prefixBase.slice(0, -1);
            let nextChar = String.fromCharCode(lastChar.charCodeAt(0) + 1);
            if (nextChar > 'Z') nextChar = 'A';
            nextPrefix = `${rest}${nextChar}-`;
            nextNum = 1;
        }

        settings.incomeSettings.receiptPrefix = nextPrefix;
        settings.incomeSettings.receiptCurrentNumber = nextNum;
        await settings.save();

        // 4. Create Receipt
        const receipt = await Receipt.create({
            receiptNo,
            date: date ? withCurrentTimeIfDateOnly(date) : new Date(),
            account: accountId,
            category: categoryId,
            payer,
            payerContact, // Added
            items,
            amount: totalAmount,
            description,
            createdBy: req.user._id
        });

        // 5. Update Account Balance (ADD Money)
        account.balance += totalAmount;
        await account.save();

        await AccountTransaction.create({
            account: account._id,
            relatedAccount: null,
            receipt: receipt._id,
            type: 'INCOME',
            amount: totalAmount,
            balanceAfter: account.balance,
            date: receipt.date,
            description: `Receipt ${receiptNo} from ${payer}`
        });

        res.status(201).json({ status: true, data: receipt, message: 'Receipt created successfully' });

        // Send WhatsApp receipt confirmation if payer contact is available
        // Run after response so UI is not blocked, but log everything for debugging
        (async () => {
            try {
                const rawContact = (receipt.payerContact || '').toString().trim();
                if (!rawContact) {
                    console.log('[receipt_confirm] skipped: payerContact empty');
                    return;
                }
                const API_URL = process.env.WHATSAPP_API_URL;
                const TOKEN = process.env.WHATSAPP_TOKEN;
                if (!API_URL || !TOKEN) {
                    console.error('[receipt_confirm] skipped: WHATSAPP_API_URL or WHATSAPP_TOKEN not configured');
                    return;
                }
                let phone = rawContact.replace(/\D/g, '');
                if (phone.length === 10) phone = '91' + phone;
                // Remove leading 0 if present after country code handling (e.g., 091...)
                if (phone.length === 11 && phone.startsWith('0')) phone = phone.slice(1);
                if (phone.length < 10 || phone.length > 15) {
                    console.error(`[receipt_confirm] skipped: invalid phone "${rawContact}" -> "${phone}"`);
                    return;
                }

                const amountStr = `₹${Number(receipt.amount).toLocaleString('en-IN')}`;

                const payload = {
                    messaging_product: 'whatsapp',
                    recipient_type: 'individual',
                    to: phone,
                    type: 'template',
                    template: {
                        name: 'reciept_confirm',
                        language: { code: 'ml' },
                        components: [{
                            type: 'body',
                            parameters: [
                                { type: 'text', text: receipt.payer || 'Customer' },
                                { type: 'text', text: amountStr }
                            ]
                        },
                        {
                            type: 'button',
                            sub_type: 'url',
                            index: '0',
                            parameters: [
                                { type: 'text', text: receipt._id.toString() }
                            ]
                        }]
                    }
                };

                console.log(`[receipt_confirm] sending to ${phone} for receipt ${receipt.receiptNo} (${receipt._id})`);
                const { data } = await axios.post(API_URL, payload, {
                    headers: { 'Authorization': `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
                    timeout: 15000
                });
                console.log('[receipt_confirm] sent:', data?.messages?.[0]?.id || data);
            } catch (error) {
                console.error('[receipt_confirm] failed:', error.response?.data ? JSON.stringify(error.response.data) : error.message);
            }
        })();

    } catch (error) {
        console.error(error);
        res.status(500).json({ status: false, message: error.message });
    }
};

export const updateReceipt = async (req, res) => {
    try {
        const { id } = req.params;
        const { date, accountId, categoryId, payer, payerContact, items, description } = req.body; // Added payerContact

        const receipt = await Receipt.findById(id);
        if (!receipt) return res.status(404).json({ status: false, message: 'Receipt not found' });

        // Security deposit receipts are generated by the contract flow and stay
        // linked to the tenant deposit ledger - they cannot be edited.
        const currentCategory = await ReceiptCategory.findById(receipt.category);
        if (isLockedCategoryName(currentCategory?.name)) {
            return res.status(403).json({ status: false, message: LOCKED_CATEGORY_MESSAGE });
        }

        // A receipt must not be moved into a system managed category either
        if (categoryId) {
            const targetCategory = await ReceiptCategory.findById(categoryId);
            if (isLockedCategoryName(targetCategory?.name)) {
                return res.status(403).json({ status: false, message: LOCKED_CATEGORY_MESSAGE });
            }
        }

        const originalAmount = receipt.amount;
        const originalAccountId = receipt.account;
        const newTotalAmount = items.reduce((sum, item) => sum + Number(item.amount), 0);

        // Robust Date Parsing with Time Preservation
        // The UI sends a full timestamp (date + current time). If only a
        // calendar date is supplied, stamp it with the current time.
        let newDate = receipt.date;
        if (date) {
            newDate = withCurrentTimeIfDateOnly(date);
        }

        if (newTotalAmount <= 0) return res.status(400).json({ status: false, message: 'Total amount must be greater than 0' });

        // 1. Handle Account & Financial Changes
        const session = await mongoose.startSession();
        try {
            session.startTransaction();

            if (String(originalAccountId) === String(accountId)) {
                const account = await Account.findById(originalAccountId).session(session);
                const newBalance = account.balance - originalAmount + newTotalAmount;

                if (newBalance < 0) {
                    await session.abortTransaction();
                    return res.status(400).json({
                        status: false,
                        message: `Insufficient balance to adjust receipt (Available: ₹${account.balance})`
                    });
                }

                account.balance = newBalance;
                await account.save({ session });

                await AccountTransaction.findOneAndUpdate(
                    { receipt: receipt._id },
                    {
                        amount: newTotalAmount,
                        date: newDate,
                        balanceAfter: account.balance,
                        description: `Receipt ${receipt.receiptNo} from ${payer}`
                    },
                    { session }
                );
            } else {
                const oldAccount = await Account.findById(originalAccountId).session(session);
                if (oldAccount.balance < originalAmount) {
                    await session.abortTransaction();
                    return res.status(400).json({
                        status: false,
                        message: `Insufficient balance in original account to reverse (Available: ₹${oldAccount.balance}, Required: ₹${originalAmount})`
                    });
                }

                oldAccount.balance -= originalAmount;
                await oldAccount.save({ session });

                await AccountTransaction.findOneAndDelete(
                    { receipt: receipt._id },
                    { session }
                );

                const newAccount = await Account.findById(accountId).session(session);
                newAccount.balance += newTotalAmount;
                await newAccount.save({ session });

                await AccountTransaction.create([{
                    account: newAccount._id,
                    receipt: receipt._id,
                    type: 'INCOME',
                    amount: newTotalAmount,
                    balanceAfter: newAccount.balance,
                    date: newDate,
                    description: `Receipt ${receipt.receiptNo} from ${payer}`
                }], { session });
            }

            await session.commitTransaction();
        } catch (txnError) {
            await session.abortTransaction();
            throw txnError;
        } finally {
            session.endSession();
        }

        // 2. Update Receipt Record
        receipt.date = newDate;
        receipt.account = accountId;
        receipt.category = categoryId;
        receipt.payer = payer;
        receipt.payerContact = payerContact; // Added
        receipt.items = items;
        receipt.amount = newTotalAmount;
        receipt.description = description;

        await receipt.save();

        res.json({ status: true, data: receipt, message: 'Receipt updated successfully' });

    } catch (error) {
        console.error(error);
        res.status(500).json({ status: false, message: error.message });
    }
};

// @desc    Download Receipt Voucher PDF
// @route   GET /api/receipts/:id/pdf
export const downloadReceiptPdf = async (req, res) => {
    try {
        const receipt = await Receipt.findById(req.params.id)
            .populate('category', 'name')
            .populate('account', 'name');

        if (!receipt) return res.status(404).json({ status: false, message: 'Receipt not found' });

        // Check if this receipt is linked to a rent due (for partial payment info)
        const rentDue = await RentDue.findOne({ 'transactions.receipt': receipt._id })
            .select('amount collectedAmount status monthYear transactions');

        const totalDue = rentDue?.amount || 0;
        // Use the snapshot stored with this specific payment so reprinting an
        // older partial receipt does not show the rent due's current balance.
        const paymentTx = rentDue?.transactions?.find(
            (t) => String(t.receipt) === String(receipt._id)
        );
        const collectedAfter = paymentTx?.collectedAfter ?? rentDue?.collectedAmount ?? 0;
        const balance = rentDue ? (totalDue - collectedAfter) : 0;
        const isPartial = balance > 0;
        const title = isPartial ? 'PARTIAL PAYMENT RECEIPT' : 'OFFICIAL RECEIPT';

        const PW = 144;
        const MG = 6;
        const CW = PW - MG * 2;
        const LH = 10;

        // Measure description height first
        const desc = receipt.description || '';
        const mDoc = new PDFDocument({ size: [PW, 1000], margin: MG });
        mDoc.font('Helvetica').fontSize(7);
        const descH = mDoc.heightOfString(desc, { width: CW - 2, lineBreak: true });
        mDoc.end();

        // Calculate total page height
        let ph = MG;
        ph += 9;                        // org full name
        ph += 7;                        // (VKJ)
        ph += 8;                        // address line 1
        ph += 8;                        // address line 2
        ph += 5;                        // hr
        ph += 10;                       // title
        ph += 5;                        // hr
        ph += LH * 4;                   // receipt#, date, from, info rows
        ph += 5;                        // hr
        ph += 8;                        // Description label
        ph += descH + 3;                // description text
        ph += 5;                        // hr
        ph += 11;                       // amount
        if (isPartial) {
            ph += 5;                    // hr
            ph += LH;                   // total due
            if (balance > 0) ph += LH;  // balance
        }
        ph += 5;                        // hr
        ph += 14;                       // total row
        ph += 5;                        // hr
        ph += 7;                        // print timestamp
        ph += MG;

        const doc = new PDFDocument({ size: [PW, ph], margin: MG });

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename=Receipt-${receipt.receiptNo}.pdf`);

        doc.pipe(res);

        let y = MG;

        const hr = () => {
            doc.lineWidth(0.5).moveTo(MG, y).lineTo(PW - MG, y).strokeColor('#000').stroke();
            y += 5;
        };

        const row = (lbl, val) => {
            const lw = 36;
            doc.font('Helvetica-Bold').fontSize(7).fillColor('#000')
                .text(lbl, MG, y, { width: lw });
            doc.font('Helvetica').fontSize(7).fillColor('#000')
                .text((val || '-') + '', MG + lw, y, { width: CW - lw, align: 'right' });
            y += LH;
        };

        doc.font('Helvetica-Bold').fontSize(7).fillColor('#000')
            .text('VELLAP KHADIMUL ISLAM JAMA-ATH COMMITTEE', MG, y, { width: CW, align: 'center' });
        y += 9;

        doc.font('Helvetica').fontSize(6).fillColor('#000')
            .text('(VKJ)', MG, y, { width: CW, align: 'center' });
        y += 7;

        doc.font('Helvetica').fontSize(5.5).fillColor('#000')
            .text('Vellap, Thrikkaripur,', MG, y, { width: CW, align: 'center' });
        y += 8;

        doc.fontSize(5.5)
            .text('Kerala 670307 | Ph: +91 9567234112', MG, y, { width: CW, align: 'center' });
        y += 8;

        hr();

        doc.font('Helvetica-Bold').fontSize(8).fillColor('#000')
            .text(title, MG, y, { width: CW, align: 'center' });
        y += 10;

        hr();

        row('Receipt#:', receipt.receiptNo);
        row('Date:', new Date(receipt.date).toLocaleString('en-GB', {
            day: '2-digit', month: 'short', year: 'numeric',
            hour: '2-digit', minute: '2-digit', hour12: true
        }));
        row('From:', receipt.payer);
        row('Contact:', receipt.payerContact || '-');

        hr();

        doc.font('Helvetica-Bold').fontSize(7).fillColor('#000')
            .text('Description', MG, y);
        y += 8;

        doc.font('Helvetica').fontSize(7).fillColor('#000')
            .text(desc, MG + 2, y, { width: CW - 2, lineBreak: true });
        y += descH + 3;

        hr();

        doc.font('Helvetica-Bold').fontSize(7).fillColor('#000')
            .text('Amount', MG, y, { width: 36 });
        doc.font('Helvetica').fontSize(7).fillColor('#000')
            .text(Number(receipt.amount).toFixed(2), MG + 36, y, { width: CW - 36, align: 'right' });
        y += 11;

        if (isPartial) {
            hr();

            doc.font('Helvetica').fontSize(7).fillColor('#000')
                .text('Total Due', MG, y, { width: 36 });
            doc.text(totalDue.toFixed(2), MG + 36, y, { width: CW - 36, align: 'right' });
            y += LH;

            if (balance > 0) {
                doc.font('Helvetica-Bold').fontSize(7).fillColor('#000')
                    .text('Balance', MG, y, { width: 36 });
                doc.text(balance.toFixed(2), MG + 36, y, { width: CW - 36, align: 'right' });
                y += LH;
            }
        }

        hr();

        doc.font('Helvetica-Bold').fontSize(9).fillColor('#000')
            .text('TOTAL', MG, y, { width: 48 });
        doc.text('Rs. ' + Number(receipt.amount).toFixed(2), MG + 48, y, { width: CW - 48, align: 'right' });
        y += 14;

        hr();

        doc.fontSize(5).fillColor('#000')
            .text('Printed: ' + new Date().toLocaleString('en-IN', {
                timeZone: 'Asia/Kolkata',
                day: '2-digit', month: 'short', year: 'numeric',
                hour: '2-digit', minute: '2-digit', hour12: true
            }), MG, y, { width: CW, align: 'center' });

        doc.end();

    } catch (error) {
        console.error(error);
        if (!res.headersSent) res.status(500).json({ status: false, message: error.message });
    }
};

// @desc    Get Thermal Print Data for Income Receipt
// @route   GET /api/print/inc/:id
export const getIncomePrintData = async (req, res) => {
    try {
        const receipt = await Receipt.findById(req.params.id)
            .populate('category')
            .populate('account');

        if (!receipt) {
            return res.status(404).json({ status: false, message: 'Receipt not found' });
        }

        const timeStr = new Date().toLocaleString('en-IN', {
            timeZone: 'Asia/Kolkata',
            day: '2-digit', month: 'short', year: 'numeric',
            hour: '2-digit', minute: '2-digit', hour12: true
        });

        const dateStr = new Date(receipt.date).toLocaleString('en-GB', {
            day: '2-digit', month: 'short', year: 'numeric',
            hour: '2-digit', minute: '2-digit', hour12: true
        });

        const desc = receipt.description || '';
        const items = receipt.items || [];
        const payerContact = receipt.payerContact ? `Ph: ${receipt.payerContact}` : '';

        const lines = [
            { type: 0, content: "VELLAP KHADIMUL ISLAM JAMA-ATH COMMITTEE", bold: 1, align: 1, format: 2 },
            { type: 0, content: "(VKJ)", bold: 1, align: 1, format: 0 },
            { type: 0, content: "Vellap, Thrikkaripur,", bold: 0, align: 1, format: 0 },
            { type: 0, content: "Kerala 670307 | Ph: +91 9567234112", bold: 0, align: 1, format: 0 },
            { type: 0, content: " ", bold: 0, align: 0, format: 0 },
            { type: 0, content: "INCOME RECEIPT", bold: 1, align: 1, format: 0 },
            { type: 0, content: "--------------------------------", bold: 0, align: 0, format: 0 },
            { type: 0, content: `Receipt#: ${receipt.receiptNo}`, bold: 0, align: 0, format: 0 },
            { type: 0, content: `Date: ${dateStr}`, bold: 0, align: 0, format: 0 },
            { type: 0, content: `Received From: ${receipt.payer}`, bold: 0, align: 0, format: 0 },
            ...(payerContact ? [{ type: 0, content: payerContact, bold: 0, align: 0, format: 0 }] : []),
            ...(receipt.category ? [{ type: 0, content: `Category: ${receipt.category.name}`, bold: 0, align: 0, format: 0 }] : []),
            { type: 0, content: "--------------------------------", bold: 0, align: 0, format: 0 },
        ];

        if (desc) {
            lines.push(
                { type: 0, content: "Description:", bold: 1, align: 0, format: 0 },
                { type: 0, content: desc, bold: 0, align: 0, format: 0 },
                { type: 0, content: "--------------------------------", bold: 0, align: 0, format: 0 },
            );
        }

        if (items.length > 0) {
            lines.push({ type: 0, content: "Items:", bold: 1, align: 0, format: 0 });
            items.forEach(item => {
                lines.push({ type: 0, content: `${item.description} Rs.${Number(item.amount).toFixed(2)}`, bold: 0, align: 2, format: 0 });
            });
            lines.push({ type: 0, content: "--------------------------------", bold: 0, align: 0, format: 0 });
        }

        lines.push(
            { type: 0, content: `Amount: Rs.${Number(receipt.amount).toFixed(2)}`, bold: 0, align: 2, format: 0 },
            { type: 0, content: "--------------------------------", bold: 0, align: 0, format: 0 },
            { type: 0, content: `TOTAL: Rs. ${Number(receipt.amount).toFixed(2)}`, bold: 1, align: 2, format: 1 },
            { type: 0, content: "--------------------------------", bold: 0, align: 0, format: 0 },
            { type: 0, content: " ", bold: 0, align: 0, format: 0 },
            { type: 0, content: "Thank you!", bold: 1, align: 1, format: 0 },
            { type: 0, content: " ", bold: 0, align: 0, format: 0 },
            { type: 0, content: timeStr, bold: 0, align: 1, format: 0 },
        );

        const printDataObject = lines.reduce((acc, item, index) => {
            acc[index] = item;
            return acc;
        }, {});

        res.json(printDataObject);
    } catch (error) {
        console.error(error);
        res.status(500).json({ status: false, message: error.message });
    }
};
