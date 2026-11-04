import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { nombaHashingPayload, type NombaWebhookBody } from '../src/lib/nomba.js';

function parseArgs(): {
  ref: string;
  amountNaira: number;
  senderName: string;
  senderAccount: string;
  bankName: string;
  targetUrl: string;
  secret: string;
} {
  const args = process.argv.slice(2);
  const get = (key: string, fallback = '') => {
    const idx = args.indexOf(`--${key}`);
    if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
    return fallback;
  };
  const has = (key: string) => args.includes(`--${key}`);

  if (has('help') || has('h')) {
    console.log(`
Nomba Webhook Simulator for Local Development & Testing

Usage:
  npx tsx scripts/simulate-nomba-webhook.ts [options]

Options:
  --ref <ref>          Payment order reference (e.g. MGT-ABC1234). If omitted, a random ref is generated.
  --amount <naira>     Transfer amount in Naira (default: 5000)
  --sender <name>      Customer sender name (default: "Tunde Customer")
  --account <number>   Sender account number (default: "0123456789")
  --bank <bankName>    Sender bank name (default: "GTBank")
  --url <url>          Target webhook URL (default: http://localhost:4000/v1/webhooks/nomba)
  --secret <secret>    Webhook signing secret (defaults to NOMBA_WEBHOOK_SECRET from env)
  --help, -h           Show this help message
`);
    process.exit(0);
  }

  const defaultRef = `MGT-${randomBytes(3).toString('hex').toUpperCase()}`;
  const ref = get('ref', defaultRef);
  const amountNaira = Number(get('amount', '5000')) || 5000;
  const senderName = get('sender', 'Tunde Customer');
  const senderAccount = get('account', '0123456789');
  const bankName = get('bank', 'GTBank');
  const targetUrl = get('url', 'http://localhost:4000/v1/webhooks/nomba');
  const secret = get('secret', process.env.NOMBA_WEBHOOK_SECRET || 'test-nomba-webhook-secret');

  return { ref: ref ?? defaultRef, amountNaira, senderName: senderName ?? "", senderAccount: senderAccount ?? "", bankName: bankName ?? "", targetUrl: targetUrl ?? "", secret: secret ?? "" } as {
    ref: string;
    amountNaira: number;
    senderName: string;
    senderAccount: string;
    bankName: string;
    targetUrl: string;
    secret: string;
  };
}

async function run() {
  const { ref, amountNaira, senderName, senderAccount, bankName, targetUrl, secret } = parseArgs();

  const transactionId = `txn_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const timestamp = new Date().toISOString();

  const payload: NombaWebhookBody = {
    event_type: 'payment_success',
    requestId: randomUUID(),
    data: {
      merchant: {
        userId: 'm_user_mock_001',
        walletId: 'm_wallet_mock_001',
      },
      transaction: {
        transactionId,
        type: 'transfer',
        time: timestamp,
        responseCode: '',
        transactionAmount: amountNaira,
        narration: `Bank Transfer payment for ${ref}`,
      },
      customer: {
        senderName,
        accountNumber: senderAccount,
        bankName,
        bankCode: '058',
      },
      order: {
        orderReference: ref,
        paymentMethod: 'bank_transfer',
      },
    },
  };

  const hashString = nombaHashingPayload(payload, timestamp);
  const signature = createHmac('sha256', secret).update(hashString).digest('base64');

  console.log('\n========================================');
  console.log('  Nomba Webhook Simulation');
  console.log('========================================');
  console.log(`Target URL:      ${targetUrl}`);
  console.log(`Order Reference: ${ref}`);
  console.log(`Amount:          NGN ${amountNaira}`);
  console.log(`Transaction ID:  ${transactionId}`);
  console.log(`Sender:          ${senderName} (${bankName} - ${senderAccount})`);
  console.log(`Signing Secret:  ${secret ? secret.slice(0, 8) + '...' : '(none)'}`);
  console.log('Sending webhook...');

  try {
    const res = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'nomba-signature': signature,
        'nomba-timestamp': timestamp,
      },
      body: JSON.stringify(payload),
    });

    const responseBody = await res.text();
    console.log(`\nResponse Status: ${res.status} ${res.statusText}`);
    try {
      console.log('Response Body:', JSON.stringify(JSON.parse(responseBody), null, 2));
    } catch {
      console.log('Response Body:', responseBody);
    }

    if (res.ok) {
      console.log('\n SUCCESS: Webhook accepted and processed.');
      console.log(` Order ${ref} should now be VERIFIED and available under the Front Desk pending table!`);
    } else {
      console.log('\n FAILED: Check the server logs above for error details.');
    }
  } catch (error: any) {
    console.error('\n Network error calling webhook:', error.message);
    console.log('Make sure megatrons-api is running on ' + targetUrl);
  }
}

run();
