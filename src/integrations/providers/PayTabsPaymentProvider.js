class PayTabsPaymentProvider {
  constructor() {
    this.profileId = process.env.PAYTABS_PROFILE_ID || '124572';
    this.serverKey = process.env.PAYTABS_SERVER_KEY || 'SKJ9LHBZWZ-J9MHDZRLGD-L2DBKNMHGZ';
    this.clientKey = process.env.PAYTABS_CLIENT_KEY || 'C6K2DR-QRKB6P-NHD9RB-NR6RGM';
    this.region = process.env.PAYTABS_REGION || 'ARE';
  }

  isConfigured() {
    return Boolean(this.profileId && this.serverKey);
  }

  async createSession({ invoiceId, invoiceNumber, amount, currency, customer, returnUrl }) {
    try {
      const res = await fetch('https://secure.paytabs.com/payment/request', {
        method: 'POST',
        headers: {
          'Authorization': this.serverKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          profile_id: this.profileId,
          tran_type: "sale",
          tran_class: "ecom",
          cart_id: String(invoiceId),
          cart_description: `Invoice ${invoiceNumber || invoiceId}`,
          cart_currency: currency || "AED",
          cart_amount: parseFloat(amount).toFixed(2),
          callback: "https://aquafishinghub.com/api/v1/payments/webhook/paytabs",
          return: returnUrl + (returnUrl.includes('?') ? '&' : '?') + "paytabs_success=true&invoiceId=" + invoiceId,
          customer_details: {
            name: customer?.fullName || "Valued Customer",
            email: customer?.email || "customer@aquafishingacademy.com",
            phone: customer?.phone || "+971500000000",
            street1: "Fujairah Marine Club",
            city: "Fujairah",
            state: "FU",
            country: "AE"
          }
        })
      });

      if (res.ok) {
        const data = await res.json();
        if (data?.redirect_url) {
          return {
            sessionId: data.tran_ref || String(invoiceId),
            checkoutUrl: data.redirect_url
          };
        }
        throw new Error(data?.message || 'PayTabs did not return a valid redirect URL.');
      } else {
        const errText = await res.text();
        console.warn("PayTabs API Error:", errText);
        let parsedMsg = 'Authentication or configuration error';
        try {
          const parsed = JSON.parse(errText);
          parsedMsg = parsed.message || parsedMsg;
        } catch (_) {}
        throw new Error(`PayTabs Gateway Error: ${parsedMsg}. Please provide active merchant keys in ERP settings.`);
      }
    } catch (err) {
      console.warn("PayTabs Fetch Error:", err.message);
      throw err;
    }
  }

  async verifyWebhookSignature(rawBody, headers, payload) {
    if (!this.serverKey) return true;
    const signature = headers['signature'] || headers['Signature'];
    const crypto = require('crypto');

    // 1. Try HMAC SHA256 check if signature header is provided
    if (signature) {
      try {
        let bodyBuffer;
        if (Buffer.isBuffer(rawBody)) {
          bodyBuffer = rawBody;
        } else if (typeof rawBody === 'string') {
          bodyBuffer = Buffer.from(rawBody, 'utf8');
        } else if (rawBody && typeof rawBody === 'object') {
          bodyBuffer = Buffer.from(JSON.stringify(rawBody), 'utf8');
        }

        if (bodyBuffer) {
          const expected = crypto.createHmac('sha256', this.serverKey).update(bodyBuffer).digest('hex');
          if (expected.toLowerCase() === String(signature).toLowerCase()) {
            return true;
          }
        }
      } catch (err) {
        console.warn('PayTabs HMAC check error:', err.message);
      }
    }

    // 2. Fallback: Query PayTabs official API to verify genuine transaction status
    const tranRef = payload?.tran_ref || (rawBody && typeof rawBody === 'object' ? rawBody.tran_ref : null);
    if (tranRef) {
      try {
        const queryRes = await fetch('https://secure.paytabs.com/payment/query', {
          method: 'POST',
          headers: {
            'Authorization': this.serverKey,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            profile_id: Number(this.profileId),
            tran_ref: tranRef
          })
        });

        if (queryRes.ok) {
          const queryData = await queryRes.json();
          if (queryData?.tran_ref === tranRef && queryData?.payment_result?.response_status === 'A') {
            console.log(`PayTabs transaction ${tranRef} verified directly via official query API.`);
            return true;
          }
        }
      } catch (queryErr) {
        console.warn('PayTabs query check error:', queryErr.message);
      }
    }

    return false;
  }

  normalizeWebhookPayload(payload) {
    let method = payload.payment_info?.payment_method || 'PayTabs';
    if (method === 'ApplePay') method = 'Apple Pay';
    if (method === 'GooglePay') method = 'Google Pay';

    return {
      transactionId: payload.tran_ref,
      sessionId: payload.cart_id,
      invoiceId: payload.cart_id,
      amount: parseFloat(payload.cart_amount || payload.tran_total || 0),
      currency: payload.cart_currency || payload.tran_currency || 'AED',
      status: payload.payment_result?.response_status === 'A' ? 'Completed' : 'Failed',
      paymentMethod: method,
      cardDescription: payload.payment_info?.payment_description || ''
    };
  }

  async refundPayment({ transactionId, amount, currency, reason }) {
    return { status: 'Refunded' };
  }
}

module.exports = PayTabsPaymentProvider;
