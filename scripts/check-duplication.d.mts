export interface JscpdDuplicateEntry {
	readonly isNew?: boolean;
	readonly kind?: string;
	readonly lines?: number;
	readonly firstFile?: { readonly name?: string; readonly start?: number; readonly end?: number };
	readonly secondFile?: { readonly name?: string; readonly start?: number; readonly end?: number };
}

export interface JscpdReport {
	readonly duplicates?: readonly JscpdDuplicateEntry[];
}

export function formatNewCloneDiagnostics(report: JscpdReport | undefined): string[];
