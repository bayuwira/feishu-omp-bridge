import { registerApp } from '@larksuiteoapi/node-sdk';
import qrcode from 'qrcode-terminal';
import type { AppConfig, TenantBrand } from '../config/schema';

export async function runRegistrationWizard(): Promise<AppConfig> {
  console.log('\nNo Lark app configuration was found. Starting the QR registration wizard.\n');

  const result = await registerApp({
    onQRCodeReady: (info) => {
      console.log('Scan this QR code with the Lark or Feishu app to create the application:\n');
      qrcode.generate(info.url, { small: true });
      const mins = Math.max(1, Math.round(info.expireIn / 60));
      console.log(`\nQR code expires in approximately ${mins} minute(s)`);
      console.log(`You can also open this URL in a browser: ${info.url}\n`);
    },
    onStatusChange: (info) => {
      if (info.status === 'domain_switched') {
        console.log('International tenant detected. Switched to the larksuite.com domain.');
      } else if (info.status === 'slow_down') {
        console.log('Polling was too fast and has been slowed automatically.');
      }
    },
  });

  const tenant: TenantBrand = result.user_info?.tenant_brand ?? 'feishu';
  const operatorOpenId = result.user_info?.open_id;

  console.log('\n✓ Application created');
  console.log(`  App ID:  ${result.client_id}`);
  console.log(`  Tenant:  ${tenant}`);

  const cfg: AppConfig = {
    accounts: {
      app: {
        id: result.client_id,
        secret: result.client_secret,
        tenant,
      },
    },
  };

  // Bootstrap the QR scanner as the initial admin. Without this seed the
  // /config gate stays open to everyone in any chat the bot joins, making
  // it awkward to ever tighten things (the operator would need to hand-edit
  // config.json to set the first admin).
  //
  // `allowedUsers` and `allowedChats` stay empty (unrestricted) by default
  // so the bot remains inviteable and responds anywhere it's invited; the
  // operator can tighten via /config later.
  if (operatorOpenId) {
    cfg.preferences = {
      access: { admins: [operatorOpenId] },
    };
    console.log(`  Admin:   ${operatorOpenId} (you; added to the administrator list automatically)`);
  } else {
    console.log(
      '  ⚠️ The QR user open_id was unavailable. An empty administrator list allows every permitted user to run sensitive commands.' +
        '\n     You can set administrators later by sending /config in Lark.',
    );
  }

  console.log('');
  return cfg;
}
