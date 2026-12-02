import pino from 'pino';
import { Boom } from '@hapi/boom';
import { Injectable, Logger } from '@nestjs/common';
import makeWASocket, { Browsers, useMultiFileAuthState, WASocket } from '@whiskeysockets/baileys';

import { BaileysSessionService } from './baileysSession.service';

@Injectable()
export class BaileysPairingService {
    constructor(
        private readonly baileysSessionService: BaileysSessionService,
    ) {}

    private readonly logger = new Logger(BaileysPairingService.name);

    private async createPairingSession(companyId: number, phoneNumber: string): Promise<{ socket: WASocket; pairingCode: string }> {
        const sessionPath = this.baileysSessionService.getSessionPath(companyId);
        const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
        const cleanNumber = phoneNumber.replace(/\D/g, "");

        if (!cleanNumber) {
            throw new Error("Invalid phone number");
        }

        const socket = makeWASocket({
            auth: state,
            browser: Browsers.ubuntu("Chrome"),
            printQRInTerminal: false,
            logger: pino({ level: "silent" }),
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
        });

        socket.ev.on("creds.update", saveCreds);

        await new Promise<void>((resolve, reject) => {
            let settled = false;
            let connectingTimer: NodeJS.Timeout | undefined;

            const finishResolve = () => {
                if (settled) {
                    return;
                }

                settled = true;

                clearTimeout(timeout);

                if (connectingTimer) {
                    clearTimeout(connectingTimer);
                }

                socket.ev.off("connection.update", listener);

                resolve();
            };
            const finishReject = (err: Error) => {
                if (settled) {
                    return;
                }

                settled = true;

                clearTimeout(timeout);

                if (connectingTimer) {
                    clearTimeout(connectingTimer);
                }

                socket.ev.off("connection.update", listener);

                reject(err);
            };
            const timeout = setTimeout(() => {
                socket.end(undefined);

                finishReject(new Error("Connection timeout when requesting paircode with WhatsApp"));
            }, 20000);
            const listener = (update: Partial<import("@whiskeysockets/baileys").ConnectionState>) => {
                const { connection, lastDisconnect, qr } = update;

                if (qr) {
                    finishResolve();

                    return;
                }
                if (connection === "connecting" && !connectingTimer) {
                    connectingTimer = setTimeout(() => {
                        finishResolve();
                    }, 2000);
                }
                if (connection === "close") {
                    const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;

                    finishReject(new Error(`Connection closed before requesting the pairing code (status: ${ statusCode })`));
                }
            };

            socket.ev.on("connection.update", listener);
        });

        const pairingCode = await socket.requestPairingCode(cleanNumber);

        this.logger.log(`Successfully generated Pairing Code for Company: "${ companyId }" - ${ pairingCode }`);

        return {
            socket,
            pairingCode,
        };
    }

    async pair(companyId: number, phoneNumber: string): Promise<string> {
        const existingSession = await this.baileysSessionService.getExistingSession(companyId);

        if (existingSession?.user) {
            throw new Error(`Company "${ companyId }" already has a connected WhatsApp session`);
        }

        const hasPersistedSession = await this.baileysSessionService.hasPersistedSession(companyId);

        if (hasPersistedSession) {
                throw new Error(
                `Company "${ companyId }" has persisted WhatsApp credentials, ` +
                `but the session could not be restored. ` +
                `Logout/cleanup is required before pairing again`,
            );
        }

        const { socket, pairingCode } = await this.createPairingSession(companyId, phoneNumber);

        this.baileysSessionService.registerSession(companyId, socket);

        return pairingCode;
    }
}
