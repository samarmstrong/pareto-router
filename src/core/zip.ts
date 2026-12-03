/**
 * Minimal zero-dependency ZIP extractor (stored + deflate) and RFC-4180 CSV parser
 * for reading Epoch AI's benchmark_data.zip without external npm dependencies.
 */

import { inflateRawSync } from "node:zlib";

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

export function extractZipEntries(buf: Buffer, targetNames: Set<string>): Map<string, string> {
	const results = new Map<string, string>();
	if (buf.length < 22) return results;

	let eocdOffset = -1;
	const minOffset = Math.max(0, buf.length - 65557);
	for (let i = buf.length - 22; i >= minOffset; i--) {
		if (buf.readUInt32LE(i) === EOCD_SIG) {
			eocdOffset = i;
			break;
		}
	}
	if (eocdOffset === -1) return results;

	const cdCount = buf.readUInt16LE(eocdOffset + 10);
	const cdOffset = buf.readUInt32LE(eocdOffset + 16);

	let pos = cdOffset;
	for (let i = 0; i < cdCount && pos + 46 <= buf.length; i++) {
		if (buf.readUInt32LE(pos) !== CD_SIG) break;
		const method = buf.readUInt16LE(pos + 10);
		const compSize = buf.readUInt32LE(pos + 20);
		const nameLen = buf.readUInt16LE(pos + 28);
		const extraLen = buf.readUInt16LE(pos + 30);
		const commentLen = buf.readUInt16LE(pos + 32);
		const localHeaderOffset = buf.readUInt32LE(pos + 42);
		const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf-8");

		pos += 46 + nameLen + extraLen + commentLen;

		const baseName = name.includes("/") ? name.slice(name.lastIndexOf("/") + 1) : name;
		if (!targetNames.has(name) && !targetNames.has(baseName)) continue;

		if (localHeaderOffset + 30 > buf.length) continue;
		if (buf.readUInt32LE(localHeaderOffset) !== LFH_SIG) continue;
		const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
		const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
		const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
		const compressed = buf.subarray(dataStart, dataStart + compSize);

		try {
			let out: Buffer;
			if (method === 0) {
				out = compressed;
			} else if (method === 8) {
				out = inflateRawSync(compressed);
			} else {
				continue;
			}
			const key = targetNames.has(name) ? name : baseName;
			results.set(key, out.toString("utf-8").replace(/^\uFEFF/, ""));
		} catch {
			// Skip unreadable entry
		}
	}

	return results;
}

export function parseCsv(text: string): Record<string, string>[] {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let inQuotes = false;

	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					field += '"';
					i++;
				} else {
					inQuotes = false;
				}
			} else {
				field += ch;
			}
		} else if (ch === '"') {
			inQuotes = true;
		} else if (ch === ",") {
			row.push(field);
			field = "";
		} else if (ch === "\r") {
			if (text[i + 1] === "\n") i++;
			row.push(field);
			rows.push(row);
			row = [];
			field = "";
		} else if (ch === "\n") {
			row.push(field);
			rows.push(row);
			row = [];
			field = "";
		} else {
			field += ch;
		}
	}
	if (field.length > 0 || row.length > 0) {
		row.push(field);
		rows.push(row);
	}

	if (rows.length < 2) return [];
	const headers = rows[0].map((h) => h.trim());
	const out: Record<string, string>[] = [];
	for (let r = 1; r < rows.length; r++) {
		const cols = rows[r];
		if (cols.length === 1 && cols[0].trim() === "") continue;
		const obj: Record<string, string> = {};
		for (let c = 0; c < headers.length; c++) {
			obj[headers[c]] = cols[c] ?? "";
		}
		out.push(obj);
	}
	return out;
}
