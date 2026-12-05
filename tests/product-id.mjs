import { readFileSync } from 'node:fs';

const product = JSON.parse(readFileSync(process.env.PRODUCT_BRAND_FILE || new URL('../product.json', import.meta.url), 'utf8'));

export const productID = product.product_id;
export const productName = product.display_name;
export const productDirectoryName = productName.replace(/[\\/:*?"<>|]/g, '-');
