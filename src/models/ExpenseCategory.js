const mongoose = require('mongoose');

const CATEGORY_STATUSES = ['Active', 'Inactive'];

/**
 * ExpenseCategory Schema (Strict Addition-Only Module)
 * Administrator-managed business expense categories with unique ID & case-insensitive name guard.
 */
const expenseCategorySchema = new mongoose.Schema(
  {
    categoryId: {
      type: String,
      unique: true,
      sparse: true,
      uppercase: true,
      trim: true,
      maxlength: 40,
    },
    code: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 60,
    },
    label: {
      type: String,
      required: [true, 'Category name is required'],
      trim: true,
      maxlength: 120,
    },
    normalizedLabel: {
      type: String,
      unique: true,
      sparse: true,
      lowercase: true,
      trim: true,
    },
    description: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
    status: {
      type: String,
      enum: CATEGORY_STATUSES,
      default: 'Active',
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
    collection: 'expense_categories',
  }
);

expenseCategorySchema.pre('validate', function (next) {
  if (this.label) {
    this.normalizedLabel = String(this.label).trim().toLowerCase();
  }
  if (!this.categoryId) {
    this.categoryId = `CAT-${Math.floor(1000 + Math.random() * 9000)}`;
  }
  if (this.isModified('status')) {
    this.isActive = this.status === 'Active';
  } else if (this.isModified('isActive')) {
    this.status = this.isActive ? 'Active' : 'Inactive';
  } else if (!this.status) {
    this.status = this.isActive === false ? 'Inactive' : 'Active';
  }
  next();
});

expenseCategorySchema.index({ isActive: 1, status: 1, label: 1 });

module.exports = mongoose.model('ExpenseCategory', expenseCategorySchema);
module.exports.CATEGORY_STATUSES = CATEGORY_STATUSES;
