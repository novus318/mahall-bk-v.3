import mongoose from 'mongoose';

// Default list of places where members currently live.
// Can be managed from Settings → Member Places.
export const DEFAULT_MEMBER_PLACES = [
    'Thayineri',
    'Dubai',
    'Sharjah',
    'Abu Dhabi',
    'Bangalore',
    'Mumbai',
    'Hyderabad',
    'Chennai',
    'Delhi',
    'Saudi Arabia',
    'Qatar',
    'Kuwait',
    'Bahrain',
    'Oman',
    'Malaysia',
    'Other States'
];

const systemSettingsSchema = mongoose.Schema({
    alertContacts: [{
        name: { type: String, required: true },
        number: { type: String, required: true }
    }],
    paymentSettings: {
        receiptPrefix: { type: String, default: 'PA-' },
        receiptCurrentNumber: { type: Number, default: 1 },
        receiptSequenceLimit: { type: Number, default: 999 }
    },
    incomeSettings: {
        receiptPrefix: { type: String, default: 'RC-' },
        receiptCurrentNumber: { type: Number, default: 1 },
        receiptSequenceLimit: { type: Number, default: 999 }
    },
    collectionSettings: {
        receiptPrefix: { type: String, default: 'MC-' }, // Mahall Collection
        receiptCurrentNumber: { type: Number, default: 1 },
        receiptSequenceLimit: { type: Number, default: 999 },
        // Automation Configuration
        automationEnabled: { type: Boolean, default: false },
        houseCronDay: { type: Number, default: 1 }, // Day of month (1-28)
        houseCronTime: { type: String, default: '10:00' }, // HH:mm (24-hour)
        memberCronDay: { type: Number, default: 1 },
        memberCronTime: { type: String, default: '10:00' }
    },
    depositSettings: {
        receiptPrefix: { type: String, default: 'SD-' },
        receiptCurrentNumber: { type: Number, default: 1 },
        receiptSequenceLimit: { type: Number, default: 999 }
    },
    rentSettings: {
        receiptPrefix: { type: String, default: 'RNT-' },
        receiptCurrentNumber: { type: Number, default: 1 },
        receiptSequenceLimit: { type: Number, default: 999 },
        // Automation Configuration
        automationEnabled: { type: Boolean, default: false },
        cronDay: { type: Number, default: 1 },
        cronTime: { type: String, default: '10:00' }
    },
    // Member module settings (e.g. list of current places)
    memberSettings: {
        places: {
            type: [String],
            default: DEFAULT_MEMBER_PLACES
        }
    },
    // OTP for settings access
    settingsOTP: {
        code: { type: String },
        expiresAt: { type: Date },
        userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
    },
    whatsappMeta: {
        waba: { type: String, default: '' },
        verifiedAt: { type: Date }
    }
}, {
    timestamps: true
});

const SystemSettings = mongoose.model('SystemSettings', systemSettingsSchema);

export default SystemSettings;
