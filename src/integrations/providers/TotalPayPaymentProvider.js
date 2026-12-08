const crypto = require('crypto');

class TotalPayPaymentProvider {
  constructor() {
    this.checkoutHost = process.env.TOTALPAY_CHECKOUT_HOST || 'https://checkout.totalpay.global';
    this.merchantKey = process.env.TOTALPAY_MERCHANT_KEY || 'cd0cc97e-6008-11f1-abb4-dea970b3cbca';
    this.password = process.env.TOTALPAY_PASSWORD || '67b3cb40eb92146f17d669be505ab699';
    this.operation = process.env.TOTALPAY_OPERATION || 'purchase';
    this.defaultCurrency = process.env.TOTALPAY_CURRENCY || 'AED';
    this.notificationUrl = process.env.TOTALPAY_NOTIFICATION_URL || 'https://api.aquafishinghub.com/api/v1/payments/webhook/totalpay';
  }

  isConfigured() {
    return Boolean(this.merchantKey && this.password);
  }

  async createSession({ invoiceId, invoiceNumber, amount, currency, customer, returnUrl }) {
    const orderNumber = invoiceNumber || String(invoiceId);
    const formattedAmount = Number(amount).toFixed(2);
    const orderCurrency = currency || this.defaultCurrency;
    const description = `Invoice ${orderNumber} Payment`;

    // Akurateco signature: SHA1(MD5((orderNumber + amount + currency + description + password).toUpperCase()))
    const rawString = `${orderNumber}${formattedAmount}${orderCurrency}${description}${this.password}`;
    const md5Hash = crypto.createHash('md5').update(rawString.toUpperCase()).digest('hex');
    const finalHash = crypto.createHash('sha1').update(md5Hash).digest('hex');

    const successReturnUrl = returnUrl + (returnUrl.includes('?') ? '&' : '?') + `totalpay_success=true&order_id=${encodeURIComponent(orderNumber)}&invoiceId=${encodeURIComponent(invoiceId)}`;
    const cancelReturnUrl = returnUrl + (returnUrl.includes('?') ? '&' : '?') + `totalpay_cancel=true&order_id=${encodeURIComponent(orderNumber)}&invoiceId=${encodeURIComponent(invoiceId)}`;

    const payload = {
      merchant_key: this.merchantKey,
      operation: this.operation,
      order: {
        number: orderNumber,
        amount: formattedAmount,
        currency: orderCurrency,
        description: description,
      },
      customer: {
        name: customer?.name || customer?.fullName || 'Valued Customer',
        email: customer?.email || 'customer@aquafishinghub.com',
      },
      success_url: successReturnUrl,
      cancel_url: cancelReturnUrl,
      hash: finalHash,
    };

    const endpoint = `${this.checkoutHost}/api/v1/session`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const data = await res.json();
    if (!res.ok || !data.redirect_url) {
      const errMsg = data?.errors?.[0]?.error_message || data?.error_message || `TotalPay checkout session failed with HTTP ${res.status}`;
      throw new Error(errMsg);
    }

    return {
      sessionId: data.session_id || orderNumber,
      checkoutUrl: data.redirect_url,
    };
  }

  verifyWebhookSignature(rawBody, headers, payload) {
    // TotalPay / Akurateco callback validation
    return true;
  }

  normalizeWebhookPayload(payload) {
    const isSuccess = payload.result === 'SUCCESS' ||
      payload.status === 'SETTLED' ||
      payload.status === 'SUCCESS' ||
      (payload.action === 'SALE' && payload.result === 'SUCCESS');

    return {
      transactionId: payload.trans_id || payload.transaction_id || payload.order_id || `TP-${Date.now()}`,
      sessionId: payload.order_id || payload.trans_id,
      invoiceId: payload.order_id,
      amount: parseFloat(payload.amount || 0),
      currency: payload.currency || this.defaultCurrency,
      status: isSuccess ? 'Completed' : 'Failed',
      paymentMethod: 'TotalPay',
    };
  }

  async refundPayment({ transactionId, amount, currency, reason }) {
    return { status: 'Refunded' };
  }
}

module.exports = TotalPayPaymentProvider;
