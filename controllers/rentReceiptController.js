import PDFDocument from 'pdfkit';
import RentReceipt from '../models/RentReceipt.js';

// Resolve the transaction snapshot for a specific rent receipt so reprinting an
// older partial receipt shows the balance as it was at that time.
const findPaymentTransaction = (rentDue, receiptId) => {
    return (rentDue?.transactions || []).find(t =>
        (t.rentReceipt && String(t.rentReceipt) === String(receiptId)) ||
        (t.receipt && String(t.receipt) === String(receiptId))
    );
};

// @desc    Get Rent Receipt
// @route   GET /api/contracts/receipts/:id
// @access  Private
export const getRentReceipt = async (req, res) => {
    try {
        const receipt = await RentReceipt.findById(req.params.id)
            .populate('rentDue')
            .populate('contract', 'tenant.name tenant.phone rooms')
            .populate('account', 'name');

        if (!receipt) {
            return res.status(404).json({ status: false, message: 'Receipt not found' });
        }

        res.json({ status: true, data: receipt });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

// @desc    Download Rent Receipt PDF
// @route   GET /api/contracts/receipts/:id/pdf
// @access  Public
export const downloadRentReceiptPdf = async (req, res) => {
    try {
        const receipt = await RentReceipt.findById(req.params.id)
            .populate('rentDue')
            .populate('contract', 'tenant.name tenant.phone rooms')
            .populate('account', 'name');

        if (!receipt) {
            return res.status(404).json({ status: false, message: 'Receipt not found' });
        }

        const PW = 144;
        const MG = 6;
        const CW = PW - MG * 2;
        const LH = 10;

        const totalDue = receipt.rentDue?.amount || 0;
        const paymentTx = findPaymentTransaction(receipt.rentDue, receipt._id);
        const collectedAfter = paymentTx?.collectedAfter ?? receipt.rentDue?.collectedAmount ?? 0;
        const balance = totalDue - collectedAfter;
        const isPartial = balance > 0;
        const title = isPartial ? 'PARTIAL PAYMENT RECEIPT' : 'RENT RECEIPT';

        const desc = receipt.description || `Rent Payment - ${receipt.monthYear || ''}`;
        const period = receipt.monthYear ? `Period: ${receipt.monthYear}` : '';
        const hasPartial = totalDue > 0 && (balance > 0 || (receipt.rentDue?.transactions?.length || 0) > 1);
        const payerName = receipt.payer?.name || receipt.contract?.tenant?.name || 'Unknown';
        const payerPhone = receipt.payer?.phone || receipt.contract?.tenant?.phone || '-';

        // Measure the description first so the page is sized correctly.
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
        row('Contact:', payerPhone);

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
