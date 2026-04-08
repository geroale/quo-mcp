#!/usr/bin/env node
/**
 * Quo/OpenPhone MCP Server
 *
 * Read/send SMS, extract 2FA codes, manage conversations.
 * Uses the Quo REST API with API key authentication.
 *
 * Environment variables:
 *   QUO_API_KEY — Quo/OpenPhone API key (required)
 *   QUO_PHONE_NUMBER_ID — Phone number ID (optional, auto-detected if not set)
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const API_KEY = process.env.QUO_API_KEY;
if (!API_KEY) {
	console.error('Error: QUO_API_KEY environment variable is required');
	process.exit(1);
}

const BASE_URL = 'https://api.openphone.com/v1';
let phoneNumberId = process.env.QUO_PHONE_NUMBER_ID || '';

async function api(path: string, options?: RequestInit): Promise<any> {
	const res = await fetch(`${BASE_URL}${path}`, {
		...options,
		headers: {
			'Authorization': API_KEY!,
			'Content-Type': 'application/json',
			...options?.headers,
		},
	});
	if (!res.ok) {
		throw new Error(`Quo API error: ${res.status} ${res.statusText}`);
	}
	return res.json();
}

async function ensurePhoneNumberId(): Promise<string> {
	if (phoneNumberId) return phoneNumberId;
	const data = await api('/phone-numbers');
	if (data.data?.length > 0) {
		phoneNumberId = data.data[0].id;
		return phoneNumberId;
	}
	throw new Error('No phone numbers found in Quo account');
}

const server = new McpServer({
	name: 'quo-mcp',
	version: '1.0.0',
});

// List phone numbers
server.registerTool(
	'quo_list_numbers',
	{
		title: 'List Phone Numbers',
		description: 'List all phone numbers in the Quo/OpenPhone account.',
		inputSchema: z.object({}).strict(),
	},
	async () => {
		const data = await api('/phone-numbers');
		const numbers = data.data.map((n: any) => ({
			id: n.id,
			number: n.number,
			formattedNumber: n.formattedNumber,
			name: n.name,
		}));
		return {
			content: [{ type: 'text', text: JSON.stringify(numbers, null, 2) }],
		};
	},
);

// List recent conversations
server.registerTool(
	'quo_recent_conversations',
	{
		title: 'Recent Conversations',
		description: 'List recent SMS conversations with participants and last activity.',
		inputSchema: z.object({
			limit: z.number().optional().default(10).describe('Max conversations to return (default: 10)'),
		}).strict(),
	},
	async (args) => {
		const { limit } = args as { limit: number };
		const pnId = await ensurePhoneNumberId();
		const data = await api(`/conversations?phoneNumberId=${pnId}&maxResults=${limit}`);
		const convos = data.data.map((c: any) => ({
			id: c.id,
			participants: c.participants,
			lastActivityAt: c.lastActivityAt,
		}));
		return {
			content: [{ type: 'text', text: JSON.stringify(convos, null, 2) }],
		};
	},
);

// Read messages from a phone number
server.registerTool(
	'quo_read_messages',
	{
		title: 'Read Messages',
		description: 'Read SMS messages from a specific phone number.',
		inputSchema: z.object({
			phone: z.string().describe('Phone number in E.164 format (e.g., +12057938166)'),
			limit: z.number().optional().default(20).describe('Max messages to return (default: 20)'),
		}).strict(),
	},
	async (args) => {
		const { phone, limit } = args as { phone: string; limit: number };
		const pnId = await ensurePhoneNumberId();
		const encoded = encodeURIComponent(phone);
		const data = await api(`/messages?phoneNumberId=${pnId}&participants=${encoded}&maxResults=${limit}`);
		const messages = data.data.map((m: any) => ({
			direction: m.direction,
			from: m.from,
			to: m.to,
			text: m.text || '(no text)',
			createdAt: m.createdAt,
		}));
		return {
			content: [{ type: 'text', text: JSON.stringify(messages, null, 2) }],
		};
	},
);

// Send SMS
server.registerTool(
	'quo_send_message',
	{
		title: 'Send SMS',
		description: 'Send an SMS message to a phone number.',
		inputSchema: z.object({
			to: z.string().describe('Recipient phone number in E.164 format (e.g., +12057938166)'),
			text: z.string().describe('Message text to send'),
		}).strict(),
	},
	async (args) => {
		const { to, text } = args as { to: string; text: string };
		const pnId = await ensurePhoneNumberId();
		const data = await api('/messages', {
			method: 'POST',
			body: JSON.stringify({
				from: pnId,
				to: [to],
				text,
			}),
		});
		return {
			content: [{ type: 'text', text: JSON.stringify({ ok: true, id: data.data?.id }, null, 2) }],
		};
	},
);

// Extract 2FA codes from recent messages
server.registerTool(
	'quo_get_2fa_code',
	{
		title: 'Get 2FA Code',
		description: 'Extract the most recent 2FA/verification code from incoming SMS messages.',
		inputSchema: z.object({
			minutes: z.number().optional().default(5).describe('Look back N minutes (default: 5)'),
		}).strict(),
	},
	async (args) => {
		const { minutes } = args as { minutes: number };
		const pnId = await ensurePhoneNumberId();
		const cutoff = new Date(Date.now() - minutes * 60 * 1000);

		// Get recent conversations
		const convData = await api(`/conversations?phoneNumberId=${pnId}&maxResults=20`);
		const codes: Array<{ code: string; from: string; text: string; at: string }> = [];

		for (const conv of convData.data || []) {
			const lastActivity = new Date(conv.lastActivityAt);
			if (lastActivity < cutoff) continue;

			const participant = conv.participants?.[0];
			if (!participant) continue;

			const encoded = encodeURIComponent(participant);
			const msgData = await api(`/messages?phoneNumberId=${pnId}&participants=${encoded}&maxResults=5`);

			for (const msg of msgData.data || []) {
				if (msg.direction !== 'incoming') continue;
				const msgTime = new Date(msg.createdAt);
				if (msgTime < cutoff) continue;

				const text = msg.text || '';
				const matches = text.match(/\b(\d{4,8})\b/g);
				if (matches) {
					codes.push({
						code: matches[0],
						from: msg.from,
						text,
						at: msg.createdAt,
					});
				}
			}
		}

		if (codes.length === 0) {
			return {
				content: [{ type: 'text', text: JSON.stringify({ found: false, message: `No 2FA codes found in the last ${minutes} minutes` }, null, 2) }],
			};
		}

		return {
			content: [{ type: 'text', text: JSON.stringify({ found: true, codes }, null, 2) }],
		};
	},
);

// Start server
const transport = new StdioServerTransport();
await server.connect(transport);
console.error('Quo MCP server running on stdio');
