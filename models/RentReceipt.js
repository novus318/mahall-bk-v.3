import mongoose from 'mongoose';

const { Schema, model } = mongoose;

const rentReceiptSchema = new Schema({
    receiptNo: {
        type: String,
        required: true,
        unique: true
    },
    date: {
        type: Date,
        default: Date.now
    },
    amount: {
        type: Number,
        required: true
    },
    rentDue: {
        type: Schema.Types.ObjectId,
        ref: 'RentDue',
        required: true
    },
    contract: {
        type: Schema.Types.ObjectId,
        ref: 'Contract'
    },
    account: {
        type: Schema.Types.ObjectId,
        ref: 'Account'
    },
    payer: {
        name: String,
        phone: String
    },
    monthYear: {
        type: String
    },
    description: String,
    mode: {
        type: String,
        default: 'CASH'
    },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' }
}, {
    timestamps: true
});

// Fast lookups for a receipt's rent due and unique receipt numbers
rentReceiptSchema.index({ rentDue: 1 });

export default model('RentReceipt', rentReceiptSchema);
