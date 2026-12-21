import { log } from '../util/log.js';

/** What the potluck feature needs from Google. Faked in tests. */
export interface SheetsApi {
  /** A new spreadsheet with the potluck columns that anyone with the link can edit. */
  create(title: string): Promise<{ id: string; url: string }>;
  /** Empties every row under the header (recurring events start each occurrence fresh). */
  clear(id: string): Promise<void>;
  /** Rows under the header (Name, Category, Item, Qty). Optional so older fakes still work. */
  rows?(id: string): Promise<string[][]>;
}

export const POTLUCK_COLUMNS = ['Name', 'Category', 'Item', 'Qty'];
const TAB = 'Potluck';

export const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

/**
 * Talks to Google as the owner's account, using a refresh token from `npm run google:auth`.
 * Service accounts have no Drive storage, so the sheets have to live in a real account.
 * Scope is drive.file: the bot can only see files it created itself.
 */
export class GoogleSheets implements SheetsApi {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(private readonly creds: { clientId: string; clientSecret: string; refreshToken: string }) {}

  async create(title: string) {
    const sheet = await this.call<{ spreadsheetId: string; spreadsheetUrl: string }>(
      'https://sheets.googleapis.com/v4/spreadsheets',
      {
        properties: { title },
        sheets: [
          {
            properties: { title: TAB, gridProperties: { frozenRowCount: 1, columnCount: POTLUCK_COLUMNS.length } },
            data: [
              {
                startRow: 0,
                startColumn: 0,
                rowData: [
                  {
                    values: POTLUCK_COLUMNS.map((v) => ({
                      userEnteredValue: { stringValue: v },
                      userEnteredFormat: { textFormat: { bold: true } },
                    })),
                  },
                ],
              },
            ],
          },
        ],
      },
    );
    await this.call(`https://www.googleapis.com/drive/v3/files/${sheet.spreadsheetId}/permissions`, {
      type: 'anyone',
      role: 'writer',
    });
    return { id: sheet.spreadsheetId, url: sheet.spreadsheetUrl };
  }

  async clear(id: string) {
    await this.call(`https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${encodeURIComponent(`${TAB}!A2:Z`)}:clear`, {});
  }

  async rows(id: string): Promise<string[][]> {
    const range = encodeURIComponent(`${TAB}!A2:D`);
    const res = await this.call<{ values?: string[][] }>(`https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${range}`);
    return res.values ?? [];
  }

  /** POST with a body, or GET without one. */
  private async call<T = unknown>(url: string, body?: unknown): Promise<T> {
    const res = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) throw new Error(`Google ${res.status} on ${new URL(url).pathname}: ${await res.text()}`);
    return (await res.json()) as T;
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: this.creds.clientId,
        client_secret: this.creds.clientSecret,
        refresh_token: this.creds.refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !body.access_token) {
      log.error(`Google sign-in failed (${body.error ?? res.status}). Run npm run google:auth again and update GOOGLE_REFRESH_TOKEN.`);
      throw new Error(`Google token refresh failed: ${body.error ?? res.status}`);
    }
    this.token = { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
    return this.token.value;
  }
}
