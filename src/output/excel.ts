/**
 * Excel formatting utilities for pay data output
 */

import * as XLSX from 'xlsx';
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
 * Converts extracted pay data to Excel format and writes to file
 * @param data - Array of pay data objects (one per file)
 * @param filePath - Output file path for the Excel file
 */
export function writePayDataAsExcel(
    data: Array<{ file: string; data: Record<string, any> }>,
    filePath: string
): void {
    if (data.length === 0) {
        throw new Error('No data to write to Excel file');
    }

    // Define column keys (flattened structure) - same order as CSV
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

    // Build header row using human-readable names from field mappings
    const headers = columnKeys.map(key => fieldMappings[key] || key);

    // Build data rows
    const rows: any[][] = [];

    for (const item of data) {
        const row: any[] = [];
        const payData = item.data;

        // Helper to safely access nested fields
        const get = (path: string): any => {
            const parts = path.split('.');
            let value: any = payData;
            for (const part of parts) {
                value = value?.[part];
                if (value === undefined || value === null) {
                    return '';
                }
            }
            return value;
        };

        // Populate row values matching column order
        row.push(item.file);
        row.push(get('check.check_number'));
        row.push(get('check.check_date'));
        row.push(get('check.pay_period_start'));
        row.push(get('check.pay_period_end'));
        row.push(get('check.salary'));
        row.push(get('check.net_pay'));
        row.push(get('check.fed_tax_income'));
        row.push(get('check.hours_worked'));
        row.push(get('gross_earnings.hours'));
        row.push(get('gross_earnings.period'));
        row.push(get('gross_earnings.ytd'));
        row.push(get('gross_earnings.regular_rate'));
        row.push(get('taxes.period'));
        row.push(get('taxes.ytd'));
        row.push(get('deductions.period'));
        row.push(get('deductions.ytd'));
        row.push(get('deposits.total'));

        rows.push(row);
    }

    // Data is already sorted by index.ts before reaching this function
    // Combine headers and data rows
    const sheetData = [headers, ...rows];

    // Create workbook and worksheet
    const workbook = XLSX.utils.book_new();
    const worksheet = XLSX.utils.aoa_to_sheet(sheetData);

    // Set column widths for better readability
    const columnWidths = columnKeys.map(() => ({ wch: 18 }));
    worksheet['!cols'] = columnWidths;

    // Add worksheet to workbook
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Pay Data');

    // Write to file
    XLSX.writeFile(workbook, filePath);
}
