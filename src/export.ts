import './config/env.js'; // validate configuration before any command logic
import { Dataset } from 'crawlee';
import { isDirectExecution } from './utils/entrypoint.js';

async function exportData() {
    const dataset = await Dataset.open();
    await dataset.exportToCSV('jobs_export.csv');
    console.log('Exported to jobs_export.csv');
}

if (isDirectExecution(import.meta.url)) {
    exportData().catch(console.error);
}
