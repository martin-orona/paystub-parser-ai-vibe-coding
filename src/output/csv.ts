/**
 * CSV formatting utilities for pay data output
 */

import { readFileSync } from 'fs';
import { join } from 'path';

// Load field mappings from JSON file
let fieldMappings: Record<string, string>;
try {
    const mappingsPath = join(__dirname, 'field_mappings.json');
    fieldMappings = JSON.parse(readFileSync(mappingsPath, 'utf8'));
} catch (error) {
    // Fallback to default mappings if file not found
    fieldMappings = {
        'file': 'File',
        'check_number': 'Check Number',
        'check_date': 'Check Date',
        'pay_period_start': 'Pay Period Start',
        'pay_period_end': 'Pay Period End',
        'salary': 'Salary',
        'net_pay': 'Net Pay',
        'fed_tax_income': 'Federal Taxable Income',
        'hours_worked': 'Hours Worked',
        'gross_earnings_hours': 'Gross Earnings Hours',
        'gross_earnings_period': 'Gross Earnings Period',
        'gross_earnings_ytd': 'Gross Earnings Year to Date',
        'gross_earnings_regular_rate': 'Gross Earnings Regular Hourly Rate',
        'taxes_period': 'Taxes Period',
        'taxes_ytd': 'Taxes Year to Date',
        'deductions_period': 'Deductions Period',
        'deductions_ytd': 'Deductions Year to Date',
        'deposits_total': 'Total Direct Deposits',
    };
}

/**
 * Converts extracted pay data to CSV format
 * @param data - Array of pay data objects (one per file)
 * @param includeHeaders - Whether to include header row (default: true)
 * @returns CSV formatted string
 */
export function formatPayDataAsCSV(
    data: Array<{ file: string; data: Record<string, any> }>,
    includeHeaders: boolean = true
): string {
    if (data.length === 0) {
        return '';
    }

    const rows: string[][] = [];

    // Define CSV column keys (flattened structure)
    const columnKeys = [
        'file',
        'check_number',
        'check_date',
        'pay_period_start',
        'pay_period_end',
        'salary',
        'net_pay',
        'fed_tax_income',
        'hours_worked',
        'gross_earnings_hours',
        'gross_earnings_period',
        'gross_earnings_ytd',
        'gross_earnings_regular_rate',
        'taxes_period',
        'taxes_ytd',
        'deductions_period',
        'deductions_ytd',
        'deposits_total',
    ];

    // Add header row if requested (using human-readable names from field mappings)
    if (includeHeaders) {
        const headers = columnKeys.map(key => fieldMappings[key] || key);
        rows.push(headers);
    }

    // Process each file's data
    for (const item of data) {
        const row: string[] = [];
        const payData = item.data;

        // Helper to safely access nested fields
        const get = (path: string): string => {
            const parts = path.split('.');
            let value: any = payData;
            for (const part of parts) {
                value = value?.[part];
                if (value === undefined || value === null) {
                    return '';
                }
            }
            return String(value);
        };

        // Populate row values matching column order
        row.push(escapeCSVField(item.file));
        row.push(escapeCSVField(get('check.check_number')));
        row.push(escapeCSVField(get('check.check_date')));
        row.push(escapeCSVField(get('check.pay_period_start')));
        row.push(escapeCSVField(get('check.pay_period_end')));
        row.push(escapeCSVField(get('check.salary')));
        row.push(escapeCSVField(get('check.net_pay')));
        row.push(escapeCSVField(get('check.fed_tax_income')));
        row.push(escapeCSVField(get('check.hours_worked')));
        row.push(escapeCSVField(get('gross_earnings.hours')));
        row.push(escapeCSVField(get('gross_earnings.period')));
        row.push(escapeCSVField(get('gross_earnings.ytd')));
        row.push(escapeCSVField(get('gross_earnings.regular_rate')));
        row.push(escapeCSVField(get('taxes.period')));
        row.push(escapeCSVField(get('taxes.ytd')));
        row.push(escapeCSVField(get('deductions.period')));
        row.push(escapeCSVField(get('deductions.ytd')));
        row.push(escapeCSVField(get('deposits.total')));

        rows.push(row);
    }

    // Convert rows to CSV string
    return rows.map(row => row.join(',')).join('\n');
}

/**
 * Escapes a field value for CSV format
 * - Wraps in quotes if contains comma, quote, or newline
 * - Escapes internal quotes by doubling them
 * @param value - Field value to escape
 * @returns Escaped field value
 */
function escapeCSVField(value: string): string {
    if (!value) {
        return '';
    }

    // Check if field needs quoting
    const needsQuotes = /[",\n\r]/.test(value);

    if (needsQuotes) {
        // Escape internal quotes by doubling them
        const escaped = value.replace(/"/g, '""');
        return `"${escaped}"`;
    }

    return value;
}
