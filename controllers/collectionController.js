import axios from 'axios';
import House from '../models/House.js';
import Member from '../models/Member.js';
import CollectionDue from '../models/CollectionDue.js';
import CollectionReceipt from '../models/CollectionReceipt.js';
import Account from '../models/Account.js';
import AccountTransaction from '../models/AccountTransaction.js';
import SystemSettings from '../models/SystemSettings.js';
import mongoose from 'mongoose';
import PDFDocument from 'pdfkit';
import { generateBulkDuesInternal } from '../services/collectionService.js';

// @desc    Update Subscription Settings
// @route   PUT /api/collections/:type/:id/subscription
// @access  Private (Admin)
const updateSubscription = async (req, res) => {
    try {
        const { type, id } = req.params; // type: 'house' or 'member'
        const { frequency, amount } = req.body;

        const Model = type === 'house' ? House : Member;
        const entity = await Model.findById(id);

        if (!entity) {
            return res.status(404).json({ status: false, message: `${type} not found` });
        }

        // Switching Logic: Block frequency change if pending dues exist for the CURRENT frequency
        const currentFrequency = entity.subscription?.frequency;
        if (frequency && currentFrequency && frequency !== currentFrequency && currentFrequency !== 'None') {
            const pendingDues = await CollectionDue.countDocuments({
                entityId: id,
                status: { $in: ['PENDING', 'PARTIAL'] },
                frequency: currentFrequency
            });

            if (pendingDues > 0) {
                return res.status(400).json({
                    status: false,
                    message: `Cannot switch to ${frequency}. Clear ${pendingDues} pending ${currentFrequency} due(s) first.`
                });
            }
        }


        entity.subscription = {
            frequency: frequency || entity.subscription?.frequency,
            amount: amount !== undefined ? amount : entity.subscription?.amount,
            startDate: new Date()
        };

        await entity.save();
        res.json({ status: true, message: 'Subscription updated', data: entity });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

// @desc    Get Dues
// @route   GET /api/collections/dues
// @access  Public/Private
const getDues = async (req, res) => {
    try {
        const { entityId, entityType, status, period, frequency, startDate, endDate, page = 1, limit = 20, search } = req.query;
        const query = {};

        if (entityId) query.entityId = entityId;
        if (entityType) query.entityType = entityType;
        if (status) query.status = status;
        if (period) query.period = period;
        if (frequency) query.frequency = frequency;

        // Date range filter on createdAt
        if (startDate || endDate) {
            query.createdAt = {};
            if (startDate) query.createdAt.$gte = new Date(startDate);
            if (endDate) {
                const end = new Date(endDate);
                end.setHours(23, 59, 59, 999);
                query.createdAt.$lte = end;
            }
        }

        // Search by entity name or customId (requires aggregation or post-filter)
        // We'll handle search via post-filter since entityId is populated later

        const pageNum = Math.max(1, Number(page));
        const limitNum = Math.min(100, Math.max(1, Number(limit)));
        const skip = (pageNum - 1) * limitNum;

        const [dues, total] = await Promise.all([
            CollectionDue.find(query)
                .populate({
                    path: 'entityId',
                    select: 'name customId house',
                    populate: { path: 'house', select: 'name customId', strictPopulate: false }
                })
                .populate({
                    path: 'transactions.receiptId',
                    select: 'account receiptNo',
                    populate: { path: 'account', select: 'name _id type' }
                })
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limitNum),
            CollectionDue.countDocuments(query)
        ]);

        // Post-filter for search (after populate)
        let filteredDues = dues;
        if (search) {
            const q = search.toLowerCase();
            filteredDues = dues.filter(d =>
                d.entityId?.name?.toLowerCase().includes(q) ||
                d.entityId?.customId?.toLowerCase().includes(q)
            );
        }

        res.json({
            status: true,
            data: filteredDues,
            pagination: {
                page: pageNum,
                limit: limitNum,
                total,
                totalPages: Math.ceil(total / limitNum)
            }
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

// @desc    Generate Single Due
// @route   POST /api/collections/generate/single
// @access  Private
const generateSingleDue = async (req, res) => {
    try {
        const { entityType, entityId, period } = req.body; // entityType: 'House' or 'Member'

        const Model = entityType === 'House' ? House : Member;
        const entity = await Model.findById(entityId);

        if (!entity) return res.status(404).json({ status: false, message: 'Entity not found' });

        const sub = entity.subscription;
        if (!sub || sub.frequency === 'None') {
            return res.status(400).json({ status: false, message: 'No active subscription' });
        }

        // Check if exists
        const exists = await CollectionDue.findOne({ entityId, period });
        if (exists) {
            if (exists.status === 'REJECTED') {
                // Reset existing rejected due
                exists.status = 'PENDING';
                exists.amount = sub.amount; // Update amount in case subscription changed
                exists.paidAmount = 0;
                exists.transactions = []; // Clear previous transactions/history
                exists.rejectionOtp = undefined;
                exists.rejectionOtpExpires = undefined;
                await exists.save();
                return res.json({ status: true, message: 'Due regenerated (previous was rejected)', data: exists });
            }
            return res.status(400).json({ status: false, message: 'Due already exists for this period' });
        }

        const due = await CollectionDue.create({
            entityType,
            entityId,
            period,
            frequency: sub.frequency,
            amount: sub.amount,
            status: 'PENDING'
        });

        res.json({ status: true, message: 'Due generated', data: due });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

// @desc    Pay Due (Partial or Full)
// @route   POST /api/collections/pay
// @access  Private
const payDue = async (req, res) => {
    const { dueId, amount, date, accountId, paymentMethod } = req.body;

    const payAmount = Number(amount);
    if (!Number.isFinite(payAmount) || payAmount <= 0) {
        return res.status(400).json({ status: false, message: 'Payment amount must be greater than zero' });
    }
    if (!accountId) {
        return res.status(400).json({ status: false, message: 'Please select an account for this payment' });
    }

    let paymentDate = new Date();
    if (date) {
        // Accept both "YYYY-MM-DD" (date input) and a full ISO timestamp.
        const dateOnly = String(date).match(/^(\d{4})-(\d{2})-(\d{2})/);
        let parsedDate;
        if (dateOnly) {
            parsedDate = new Date(
                Number(dateOnly[1]),
                Number(dateOnly[2]) - 1,
                Number(dateOnly[3]),
                12, 0, 0
            );
        } else {
            parsedDate = new Date(date);
        }
        if (Number.isNaN(parsedDate.getTime())) {
            return res.status(400).json({ status: false, message: 'Invalid payment date' });
        }
        // Local noon keeps the stored date on the intended day in any timezone.
        paymentDate = parsedDate;
    }

    let session;
    let receipt;
    let due;

    try {
        due = await CollectionDue.findById(dueId);
        if (!due) {
            return res.status(404).json({ status: false, message: 'Due record not found' });
        }

        const remaining = due.amount - due.paidAmount;
        if (payAmount > remaining) {
            return res.status(400).json({ status: false, message: `Amount exceeds remaining due (${remaining})` });
        }

        // Get Entity Name for 'Payer'
        let payerInfo = { name: "Unknown" };
        let payerCustomId = '';
        let payerPhone = '';
        if (due.entityType === 'House') {
            const h = await House.findById(due.entityId).populate('head');
            payerCustomId = h ? h.customId : '';
            payerInfo = {
                name: h ? `${h.name} (${h.customId})` : "House",
                entityType: 'House',
                entityId: due.entityId
            };
            if (h && h.head) {
                payerPhone = h.head.whatsapp || h.head.mobile || '';
            }
        } else {
            const m = await Member.findById(due.entityId);
            payerCustomId = m ? m.customId : '';
            payerInfo = {
                name: m ? `${m.name} (${m.customId})` : "Member",
                entityType: 'Member',
                entityId: due.entityId
            };
            if (m) {
                payerPhone = m.whatsapp || m.mobile || '';
            }
        }

        session = await mongoose.startSession();
        await session.withTransaction(async () => {
            // Re-read inside the transaction so two concurrent partial payments
            // cannot both pass the remaining-amount check.
            due = await CollectionDue.findById(dueId).session(session);
            if (!due) throw new Error('Due record not found');

            const remainingNow = due.amount - due.paidAmount;
            if (payAmount > remainingNow) {
                throw new Error(`Amount exceeds remaining due (${remainingNow})`);
            }

            // 1. Generate receipt number atomically
            let settings = await SystemSettings.findOne().session(session);
            if (!settings) {
                const created = await SystemSettings.create([{}], { session });
                settings = created[0];
            }

            const prefix = settings.collectionSettings?.receiptPrefix || 'MC-';
            const nextNum = settings.collectionSettings?.receiptCurrentNumber || 1;
            const receiptNo = `${prefix}${paymentDate.getFullYear()}-${nextNum}`;

            await SystemSettings.updateOne(
                { _id: settings._id },
                { $inc: { 'collectionSettings.receiptCurrentNumber': 1 } },
                { session }
            );

            // 2. Credit the selected account atomically
            const account = await Account.findByIdAndUpdate(
                accountId,
                { $inc: { balance: payAmount } },
                { new: true, session }
            );
            if (!account) throw new Error('Selected account not found');

            // 3. Create Receipt
            const [createdReceipt] = await CollectionReceipt.create([{
                receiptNo,
                amount: payAmount,
                date: paymentDate,
                account: account._id,
                dueId: due._id,
                payer: payerInfo,
                description: `Payment for ${due.period} (${due.frequency})`,
                mode: paymentMethod || 'CASH'
            }], { session });
            receipt = createdReceipt;

            // 4. Update Due (keep a snapshot of this payment for reprints)
            const paidAfter = due.paidAmount + payAmount;
            due.paidAmount = paidAfter;
            due.status = paidAfter >= due.amount ? 'PAID' : 'PARTIAL';
            due.transactions.push({
                date: paymentDate,
                amount: payAmount,
                account: account._id,
                paidAfter,
                balanceAfter: due.amount - paidAfter,
                receiptId: receipt._id,
                notes: paymentMethod
            });
            await due.save({ session });

            // 5. Record the account transaction
            await AccountTransaction.create([{
                account: account._id,
                type: 'INCOME',
                amount: payAmount,
                balanceAfter: account.balance,
                date: paymentDate,
                description: `Collection from ${payerInfo.name} - ${due.period} (${due.frequency})`,
                collectionReceipt: receipt._id
            }], { session });
        });

        // 6. Send WhatsApp Notification
        if (payerPhone) {
            const API_URL = process.env.WHATSAPP_API_URL;
            const TOKEN = process.env.WHATSAPP_TOKEN;
            if (API_URL && TOKEN) {
                let phone = payerPhone.replace(/\D/g, '');
                if (phone.length === 10) phone = '91' + phone;

                const amountStr = `₹${payAmount.toLocaleString('en-IN')}`;

                const payload = {
                    messaging_product: 'whatsapp',
                    to: phone,
                    type: 'template',
                    template: {
                        name: 'due_confirm',
                        language: { code: 'ml' },
                        components: [{
                            type: 'body',
                            parameters: [
                                { type: 'text', text: payerInfo.name },
                                { type: 'text', text: payerCustomId },
                                { type: 'text', text: due.period },
                                { type: 'text', text: amountStr }
                            ]
                        },
                        {
                            type: 'button',
                            sub_type: 'url',
                            index: '0',
                            parameters: [
                                { type: 'text', text: 'api/collections/receipts/' + receipt._id.toString() + '/pdf' }
                            ]
                        }]
                    }
                };

                axios.post(API_URL, payload, {
                    headers: { 'Authorization': `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
                    timeout: 10000
                }).catch(error => {
                    console.error('Failed to send due_confirm WhatsApp:', error.response?.data || error.message);
                });
            }
        }

        res.json({ status: true, message: 'Payment recorded', data: { receipt, due } });

    } catch (error) {
        console.error(error);
        res.status(400).json({ status: false, message: error.message });
    } finally {
        if (session) session.endSession();
    }
};


// @desc    Initiate Rejection (Send OTP)
// @route   POST /api/collections/reject/initiate
// @access  Private
const initiateRejection = async (req, res) => {
    try {
        const { dueId } = req.body;
        const due = await CollectionDue.findById(dueId);
        if (!due) return res.status(404).json({ status: false, message: 'Due not found' });

        // Generate OTP
        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        const otpExpires = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        // Save OTP
        due.rejectionOtp = otp;
        due.rejectionOtpExpires = otpExpires;
        await due.save();

        // Get Notification Contacts
        const settings = await SystemSettings.findOne();
        const contacts = settings?.alertContacts || [];

        if (contacts.length === 0) {
            return res.status(400).json({ status: false, message: 'No notification contacts configured in settings' });
        }

        // Send WhatsApp OTP to each contact
        const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
        // Use generic API URL or construct from env
        const API_URL = process.env.WHATSAPP_API_URL;

        if (!WHATSAPP_TOKEN || !API_URL) {
            return res.status(500).json({ status: false, message: 'WhatsApp configuration missing' });
        }

        let sentCount = 0;
        for (const contact of contacts) {
            if (!contact.number) continue;

            const payload = {
                messaging_product: 'whatsapp',
                to: contact.number,
                type: 'template',
                template: {
                    name: 'otp', // TEMPLATE NAME from user request
                    language: { code: 'en' },
                    components: [
                        {
                            type: 'body',
                            parameters: [{ type: 'text', text: otp }],
                        },
                        {
                            type: 'button',
                            sub_type: 'url',
                            index: '0',
                            parameters: [{ type: 'text', text: otp }],
                        },
                    ]
                }
            };

            try {
                await axios.post(API_URL, payload, {
                    headers: {
                        'Authorization': `Bearer ${WHATSAPP_TOKEN}`,
                        'Content-Type': 'application/json'
                    }
                });
                sentCount++;
            } catch (err) {
                console.error(`Failed to send OTP to ${contact.number}:`, err.response?.data || err.message);
            }
        }

        if (sentCount === 0) {
            return res.status(500).json({ status: false, message: 'Failed to send OTP messages' });
        }

        res.json({ status: true, message: `OTP sent to ${sentCount} contact(s)` });

    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

// @desc    Confirm Rejection (Verify OTP)
// @route   POST /api/collections/reject/confirm
// @access  Private
const confirmRejection = async (req, res) => {
    try {
        const { dueId, otp } = req.body;
        const due = await CollectionDue.findById(dueId);
        if (!due) return res.status(404).json({ status: false, message: 'Due not found' });

        if (!due.rejectionOtp || !due.rejectionOtpExpires) {
            return res.status(400).json({ status: false, message: 'No OTP generated' });
        }

        if (new Date() > due.rejectionOtpExpires) {
            return res.status(400).json({ status: false, message: 'OTP expired' });
        }

        if (due.rejectionOtp !== otp) {
            return res.status(400).json({ status: false, message: 'Invalid OTP' });
        }

        // OTP Verified - Perform Rejection
        due.status = 'REJECTED';
        due.rejectionOtp = undefined;
        due.rejectionOtpExpires = undefined;
        await due.save();

        res.json({ status: true, message: 'Due rejected successfully', data: due });

    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

// @desc    Get Collection Receipt
// @route   GET /api/collections/receipts/:id
// @access  Private
const getCollectionReceipt = async (req, res) => {
    try {
        const receipt = await CollectionReceipt.findById(req.params.id)
            .populate({
                path: 'payer.entityId',
                select: 'name customId address phone' // Fetch address/phone if available
            })
            .populate('dueId'); // To get period/frequency details if needed

        if (!receipt) {
            return res.status(404).json({ status: false, message: 'Receipt not found' });
        }

        res.json({ status: true, data: receipt });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

// @desc    Download Collection Receipt PDF
// @route   GET /api/collections/receipts/:id/pdf
// @access  Private
const downloadCollectionReceiptPdf = async (req, res) => {
    try {
        const receipt = await CollectionReceipt.findById(req.params.id)
            .populate({
                path: 'payer.entityId',
                select: 'name customId address phone'
            })
            .populate('dueId');

        if (!receipt) {
            return res.status(404).json({ status: false, message: 'Receipt not found' });
        }

        const PW = 144;
        const MG = 6;
        const CW = PW - MG * 2;
        const LH = 10;

        const totalDue = receipt.dueId?.amount || 0;
        // Use the snapshot stored with this specific payment so reprinting an
        // older partial receipt does not show the due's current balance.
        const paymentTx = (receipt.dueId?.transactions || []).find(
            (t) => String(t.receiptId) === String(receipt._id)
        );
        const paidAfter = paymentTx?.paidAfter ?? receipt.dueId?.paidAmount ?? 0;
        const balance = totalDue - paidAfter;
        const isPartial = balance > 0;
        const title = isPartial ? 'PARTIAL PAYMENT RECEIPT' : 'COLLECTION RECEIPT';
        const desc = receipt.description;
        const period = receipt.dueId?.period ? `Period: ${receipt.dueId.period}` : '';
        const hasPartial = totalDue > 0 && (balance > 0 || (receipt.dueId?.transactions?.length || 0) > 1);
        const payerName = receipt.payer.entityId?.name || receipt.payer.name || 'Unknown';
        const houseId = receipt.payer.entityType === 'House'
            ? receipt.payer.entityId?.customId
            : (receipt.payer.entityId?.customId || '-');

        const mDoc = new PDFDocument({ size: [PW, 1000], margin: MG });
        mDoc.font('Helvetica').fontSize(7);
        const descH = mDoc.heightOfString(desc, { width: CW - 4, lineBreak: true });
        mDoc.end();

        let ph = MG;
        ph += 9;                        // org full name
        ph += 7;                        // (VKJ)
        ph += 8;                        // address line 1
        ph += 8;                        // address line 2
        ph += 5;                        // hr
        ph += 10;                       // title
        ph += 5;                        // hr
        ph += LH * 4;                   // info rows
        ph += 5;                        // hr
        ph += 8;                        // Description label
        ph += descH + 3;                // description text
        if (period) ph += 8;            // period line
        ph += 5;                        // hr
        ph += 11;                       // amount line
        if (hasPartial) {
            ph += 5;                    // hr
            ph += LH;                   // total due
            if (balance > 0) ph += LH;  // balance
        }
        ph += 5;                        // hr
        ph += 14;                       // total line
        ph += 5;                        // hr
        ph += 11;                       // signature label + gap
        ph += 7;                        // signature line
        ph += 7;                        // print timestamp
        ph += MG;                       // bottom padding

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
        row('Date:', new Date(receipt.date).toLocaleDateString('en-GB', {
            day: '2-digit', month: 'short', year: 'numeric'
        }));
        row('From:', payerName);
        row('House:', houseId);

        hr();

        doc.font('Helvetica-Bold').fontSize(7).fillColor('#000')
            .text('Description', MG, y);
        y += 8;

        doc.font('Helvetica').fontSize(7).fillColor('#000')
            .text(desc, MG + 3, y, { width: CW - 3, lineBreak: true });
        y += descH + 3;

        if (period) {
            doc.fontSize(6).fillColor('#000')
                .text(period, MG + 3, y, { width: CW - 3 });
            y += 8;
        }

        hr();

        doc.font('Helvetica-Bold').fontSize(7).fillColor('#000')
            .text('Amount', MG, y, { width: 36 });
        doc.font('Helvetica').fontSize(7).fillColor('#000')
            .text(Number(receipt.amount).toFixed(2), MG + 36, y, { width: CW - 36, align: 'right' });
        y += 11;

        if (hasPartial) {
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
        if (!res.headersSent) {
            res.status(500).json({ status: false, message: error.message });
        }
    }
};

// @desc    Get Print Data for Bluetooth Receipt Printer
// @route   GET /api/collections/receipts/:id/print
// @access  Public
const getCollectionPrintData = async (req, res) => {
    try {
        const receipt = await CollectionReceipt.findById(req.params.id)
            .populate({
                path: 'payer.entityId',
                select: 'name customId address phone'
            })
            .populate('dueId');

        if (!receipt) {
            return res.status(404).json({ status: false, message: 'Receipt not found' });
        }

        const desc = receipt.description || '';
        const period = receipt.dueId?.period || '';
        const totalDue = receipt.dueId?.amount || 0;
        // Use this payment's snapshot rather than the due's current balance.
        const paymentTx = (receipt.dueId?.transactions || []).find(
            (t) => String(t.receiptId) === String(receipt._id)
        );
        const paidAfter = paymentTx?.paidAfter ?? receipt.dueId?.paidAmount ?? 0;
        const balance = totalDue - paidAfter;
        const isPartial = balance > 0;
        const title = isPartial ? 'PARTIAL PAYMENT RECEIPT' : 'COLLECTION RECEIPT';
        const hasPartial = totalDue > 0 && (balance > 0 || (receipt.dueId?.transactions?.length || 0) > 1);
        const payerName = receipt.payer.entityId?.name || receipt.payer.name || 'Unknown';
        const customId = receipt.payer.entityId?.customId || '-';
        const dateStr = new Date(receipt.date).toLocaleDateString('en-GB', {
            day: '2-digit', month: 'short', year: 'numeric'
        });
        const timeStr = new Date().toLocaleString('en-IN', {
            timeZone: 'Asia/Kolkata',
            day: '2-digit', month: 'short', year: 'numeric',
            hour: '2-digit', minute: '2-digit', hour12: true
        });

        const lines = [
            { type: 0, content: "VELLAP KHADIMUL ISLAM JAMA-ATH COMMITTEE", bold: 1, align: 1, format: 2 },
            { type: 0, content: "(VKJ)", bold: 1, align: 1, format: 0 },
            { type: 0, content: "Vellap, Thrikkaripur,", bold: 0, align: 1, format: 0 },
            { type: 0, content: "Kerala 670307 | Ph: +91 9567234112", bold: 0, align: 1, format: 0 },
            { type: 0, content: " ", bold: 0, align: 0, format: 0 },
            { type: 0, content: title, bold: 1, align: 1, format: 0 },
            { type: 0, content: "--------------------------------", bold: 0, align: 0, format: 0 },
            { type: 0, content: `Receipt#: ${receipt.receiptNo}`, bold: 0, align: 0, format: 0 },
            { type: 0, content: `Date: ${dateStr}`, bold: 0, align: 0, format: 0 },
            { type: 0, content: `From: ${payerName}`, bold: 0, align: 0, format: 0 },
            { type: 0, content: `House: ${customId}`, bold: 0, align: 0, format: 0 },
            { type: 0, content: "--------------------------------", bold: 0, align: 0, format: 0 },
            { type: 0, content: "Description:", bold: 1, align: 0, format: 0 },
            { type: 0, content: desc, bold: 0, align: 0, format: 0 },
        ];

        if (period) {
            lines.push({ type: 0, content: `Period: ${period}`, bold: 0, align: 0, format: 0 });
        }

        lines.push({ type: 0, content: "--------------------------------", bold: 0, align: 0, format: 0 });
        lines.push({ type: 0, content: `Amount: Rs. ${Number(receipt.amount).toFixed(2)}`, bold: 0, align: 2, format: 0 });

        if (hasPartial) {
            lines.push({ type: 0, content: "--------------------------------", bold: 0, align: 0, format: 0 });
            lines.push({ type: 0, content: `Total Due: Rs. ${totalDue.toFixed(2)}`, bold: 0, align: 2, format: 0 });
            if (balance > 0) {
                lines.push({ type: 0, content: `Balance: Rs. ${balance.toFixed(2)}`, bold: 1, align: 2, format: 0 });
            }
        }

        lines.push(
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

// @desc    Get Distinct Periods
// @route   GET /api/collections/periods
// @access  Public/Private
const getCollectionPeriods = async (req, res) => {
    try {
        const periods = await CollectionDue.distinct('period');
        // Sort periods logic (MM-YYYY or YYYY)
        // Simple alpha sort works for YYYY, but MM-YYYY needs customized sorting if accurate chronological order is needed.
        // For now, simple sort or descending.

        // Let's sort explicitly if standard date format
        // But since format is mixed, regular sort might suffice or customized.
        periods.sort().reverse();

        res.json({ status: true, data: periods });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

// @desc    Generate Dues in Bulk (Automation Trigger)
// @route   POST /api/collections/generate/bulk
// @access  Private/System
const generateBulkDues = async (req, res) => {
    try {
        const { entityType, period, frequency = 'Monthly' } = req.body;

        const { generatedCount, skippedCount, targetPeriod } = await generateBulkDuesInternal({
            entityType,
            period,
            frequency
        });

        res.json({
            status: true,
            message: `Bulk generation complete for ${targetPeriod} (${frequency})`,
            data: { generated: generatedCount, skipped: skippedCount, period: targetPeriod }
        });

    } catch (error) {
        console.error("Bulk Generation Error:", error);
        res.status(500).json({ status: false, message: error.message });
    }
};

// @desc    Get Arrears Summary
// @route   GET /api/collections/arrears
// @access  Private
const getArrearsSummary = async (req, res) => {
    try {
        const { entityType, search, page = 1, limit = 20, sort = 'amount', order = 'desc' } = req.query;

        const match = { status: { $in: ['PENDING', 'PARTIAL'] } };
        if (entityType && entityType !== 'All') {
            match.entityType = entityType;
        }

        const pipeline = [
            { $match: match },
            {
                $group: {
                    _id: { entityId: '$entityId', entityType: '$entityType' },
                    totalAmount: { $sum: { $subtract: ['$amount', '$paidAmount'] } },
                    pendingCount: { $sum: 1 },
                    periods: { $push: '$period' }
                }
            },
            {
                $lookup: {
                    from: 'houses',
                    localField: '_id.entityId',
                    foreignField: '_id',
                    as: 'houseInfo'
                }
            },
            {
                $lookup: {
                    from: 'members',
                    localField: '_id.entityId',
                    foreignField: '_id',
                    as: 'memberInfo'
                }
            },
            {
                $lookup: {
                    from: 'houses',
                    localField: 'memberInfo.house',
                    foreignField: '_id',
                    as: 'memberHouseInfo'
                }
            },
            {
                $project: {
                    entityId: '$_id.entityId',
                    entityType: '$_id.entityType',
                    totalAmount: 1,
                    pendingCount: 1,
                    periods: 1,
                    entity: {
                        $cond: [
                            { $eq: ['$_id.entityType', 'House'] },
                            { $arrayElemAt: ['$houseInfo', 0] },
                            {
                                $mergeObjects: [
                                    { $arrayElemAt: ['$memberInfo', 0] },
                                    { house: { $arrayElemAt: ['$memberHouseInfo', 0] } }
                                ]
                            }
                        ]
                    }
                }
            }
        ];

        // Search filter (after $project so we can search entity.name, entity.customId, house.name)
        if (search) {
            const q = search.toLowerCase();
            pipeline.push({
                $match: {
                    $or: [
                        { 'entity.name': { $regex: q, $options: 'i' } },
                        { 'entity.customId': { $regex: q, $options: 'i' } },
                        { 'entity.house.name': { $regex: q, $options: 'i' } },
                        { 'entity.house.customId': { $regex: q, $options: 'i' } },
                        { entityType: { $regex: q, $options: 'i' } }
                    ]
                }
            });
        }

        // Sort
        const sortField = sort === 'name' ? 'entity.name' : sort === 'pending' ? 'pendingCount' : 'totalAmount';
        const sortOrder = order === 'asc' ? 1 : -1;
        pipeline.push({ $sort: { [sortField]: sortOrder } });

        // Get total count before pagination
        const countPipeline = [...pipeline, { $count: 'total' }];
        const countResult = await CollectionDue.aggregate(countPipeline);
        const total = countResult[0]?.total || 0;

        // Paginate
        const pageNum = Math.max(1, Number(page));
        const limitNum = Math.min(100, Math.max(1, Number(limit)));
        const skip = (pageNum - 1) * limitNum;
        pipeline.push({ $skip: skip }, { $limit: limitNum });

        const arrears = await CollectionDue.aggregate(pipeline);

        res.json({
            status: true,
            data: arrears,
            pagination: {
                page: pageNum,
                limit: limitNum,
                total,
                totalPages: Math.ceil(total / limitNum)
            }
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

// @desc    Send Arrears Summary Reminder
// @route   POST /api/collections/remind/summary
// @access  Private
const sendArrearsReminder = async (req, res) => {
    try {
        const { entityId, entityType } = req.body;

        // 1. Get Arrears for this entity
        const dues = await CollectionDue.find({
            entityId,
            status: { $in: ['PENDING', 'PARTIAL'] }
        });

        if (dues.length === 0) {
            return res.status(400).json({ status: false, message: 'No pending dues found' });
        }

        const totalAmount = dues.reduce((sum, d) => sum + (d.amount - d.paidAmount), 0);
        const periodsList = dues.map(d => d.period).join(', ');

        // 2. Get Entity Info (to get WhatsApp number)
        const Model = entityType === 'House' ? House : Member;
        let entity;
        
        if (entityType === 'House') {
            entity = await Model.findById(entityId).populate('head');
        } else {
            entity = await Model.findById(entityId);
        }

        if (!entity) return res.status(404).json({ status: false, message: 'Entity not found' });

        const recipientName = entityType === 'House' ? entity.head?.name : entity.name;
        let recipientNumber = entityType === 'House' 
            ? (entity.head?.whatsapp || entity.head?.mobile)
            : (entity.whatsapp || entity.mobile);

        if (!recipientNumber) {
            return res.status(400).json({ status: false, message: 'No contact number found' });
        }

        // 3. Send WhatsApp
        const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
        const API_URL = process.env.WHATSAPP_API_URL;

        if (!WHATSAPP_TOKEN || !API_URL) {
            return res.status(500).json({ status: false, message: 'WhatsApp configuration missing' });
        }

        // Clean number
        let phone = recipientNumber.replace(/\D/g, '');
        if (phone.length === 10) phone = '91' + phone;

        const payload = {
            messaging_product: 'whatsapp',
            to: phone,
            type: 'template',
            template: {
                name: 'due_reminder_summary', 
                language: { code: 'ml' },
                components: [
                    {
                        type: 'body',
                        parameters: [
                            { type: 'text', text: recipientName || 'Recipient' },
                            { type: 'text', text: `₹${totalAmount}` },
                            { type: 'text', text: periodsList }
                        ]
                    },
                    {
                        type: 'button',
                        sub_type: 'url',
                        index: '0',
                        parameters: [
                            { type: 'text', text: (entityType === 'House' ? 'hou/' : 'mem/') + entityId }
                        ]
                    }
                ]
            }
        };

        await axios.post(API_URL, payload, {
            headers: {
                'Authorization': `Bearer ${WHATSAPP_TOKEN}`,
                'Content-Type': 'application/json'
            }
        });

        res.json({ status: true, message: 'Arrears reminder sent' });

    } catch (error) {
        console.error(error);
        res.status(500).json({ status: false, message: error.message });
    }
};

const getPublicEntityDetails = async (req, res) => {
    try {
        const { type, id } = req.params;
        const isHouse = type === 'hou';

        if (isHouse) {
            const house = await House.findById(id)
                .populate('family', 'name customId')
                .populate('head', 'name customId mobile whatsapp');
            if (!house) return res.status(404).json({ status: false, message: 'House not found' });
            res.json({ status: true, data: house });
        } else {
            const member = await Member.findById(id)
                .populate('house', 'name customId')
                .populate('family', 'name customId');
            if (!member) return res.status(404).json({ status: false, message: 'Member not found' });
            res.json({ status: true, data: member });
        }
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

const getPublicEntityDues = async (req, res) => {
    try {
        const { type, id } = req.params;
        const entityType = type === 'hou' ? 'House' : 'Member';

        const dues = await CollectionDue.find({ entityId: id, entityType })
            .populate({
                path: 'entityId',
                select: 'name customId houseId',
                populate: { path: 'houseId', select: 'customId', strictPopulate: false }
            })
            .populate({
                path: 'transactions.receiptId',
                select: 'account receiptNo',
                populate: { path: 'account', select: 'name _id type' }
            })
            .sort({ createdAt: -1 });

        res.json({ status: true, data: dues });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

export {
    updateSubscription,
    getDues,
    generateSingleDue,
    payDue,
    initiateRejection,
    confirmRejection,
    getCollectionReceipt,
    downloadCollectionReceiptPdf,
    getCollectionPrintData,
    getCollectionPeriods,
    generateBulkDues,
    getArrearsSummary,
    sendArrearsReminder,
    getPublicEntityDues,
    getPublicEntityDetails
};
