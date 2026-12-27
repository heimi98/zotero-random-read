# Zotero Reading Toolbox

Zotero Reading Toolbox adds random reading, PDF zoom and OCR to Zotero.
The random reading feature helps you rediscover papers from
the collections you already care about. It adds a dice button near Zotero's tab
bar and opens a readable attachment from your selected Zotero folders.

The selection is weighted by local reading history, so documents that have never
been opened through the plugin, have not been opened for a long time, or have
been opened less often are more likely to appear.

The interface is available in English and Simplified Chinese. The book icon
identifies the plugin in Zotero settings and the Add-ons manager. The dice in
the main toolbar opens a random attachment.

## Features

- Adds a dice button to Zotero's main window.
- Randomly opens readable attachments from selected Zotero collections.
- Lets you choose collections from a Zotero-style tree picker.
- Automatically includes child collections when a parent collection is selected.
- Tracks random-read history locally on the current device.
- Provides a clear reading data action to reset local random-read history.
- Applies a default PDF page size whenever Zotero's built-in PDF reader opens a
  PDF.
- Adds a searchable text layer to scanned PDFs using Baidu Qianfan or PaddlePaddle AI Studio.

## Installation

Requires Zotero 9.x, 10.0.x, or 11.0.x.

Download the latest `.xpi` package from the GitHub Releases page, then install
it in Zotero:

1. Open `Tools` > `Add-ons`.
2. Click the gear menu.
3. Choose `Install Add-on From File...`.
4. Select the downloaded `.xpi` file.
5. Restart Zotero if prompted.

## Usage

1. Open Zotero preferences and select `Zotero Reading Toolbox` > `Random Read`.
2. Click `Add folder`.
3. Select the Zotero collections that should be part of the random pool.
4. Click the dice button in the main Zotero window.

To change how PDFs open, use the `PDF Zoom` tab in the plugin
preferences. The setting supports actual size, fit to page, fit to width, and a
custom percentage.

To start fresh, click `Clear reading data` in the plugin preferences. This only
removes the plugin's local random-read history; it does not delete Zotero items,
collections, files, or annotations.

## PDF OCR

In **Zotero Reading Toolbox → PDF OCR**, choose a service and a model.
The plugin stores a separate credential and model selection for each service.

### Baidu AI Cloud · Qianfan

1. Sign in to the Baidu AI Cloud console and open **Security Authentication → API Key**. [Baidu AI Cloud console](https://console.bce.baidu.com/iam/)
2. Choose **Create API Key**, select **Qianfan ModelBuilder**, and include your V2 application in the key's resource scope. You can reuse an existing key with this access. [Official Qianfan tutorial, step 2](https://cloud.baidu.com/doc/qianfan-api/s/ym9chdsy5)
3. Copy the full key from the API Key list and paste it into **API Key**. [PaddleOCR-VL-1.8 API reference](https://cloud.baidu.com/doc/qianfan-api/s/Smwbk778j)

[PP-StructureV3 API reference](https://cloud.baidu.com/doc/qianfan-api/s/dmwbqm1es)

### PaddlePaddle AI Studio

Open the PaddleOCR task page, copy the token from the API example and paste
it into **Access token**. The plugin uses the asynchronous job API.
[PaddleOCR task page](https://aistudio.baidu.com/paddleocr/task) · [Official API guide](https://ai.baidu.com/ai-doc/AISTUDIO/fml7mozw5)

Both services offer both models. **PP-StructureV3** is the AI Studio default. It provides line coordinates
and layout order for two-column papers. **PaddleOCR-VL-1.8** provides region
coordinates. Text selection within a paragraph may be less precise.

### Run OCR

The field displays dots and saves the key automatically in Zotero's login manager.
Select all dots and paste a new key to replace it. Clear the field to remove it.
Open a PDF and choose an action from the reader's OCR menu.
Enter page numbers in file order, counting the cover as page 1. For example,
`1 3-6 8` selects pages 1, 3, 4, 5, 6 and 8. Leave the field blank to check
the entire PDF.

- **Recognize pages without text** processes image pages without selectable text.
- **Redo OCR** replaces identifiable invisible OCR text on scanned pages.
  Pages with ambiguous text layers are skipped and reported by page number.

When line coordinates are missing, the plugin tries to locate the rows in the
scanned layout block. If some text remains unplaced, a first pass writes only
the located text. Re-OCR preserves the existing text layer on that page.
The completion message lists affected pages.

After confirmation, the plugin sends up to two selected page images at a time to the chosen service. Qianfan PP-StructureV3 returns results directly. The asynchronous models check for results more frequently during the first few seconds.
It checks the resulting text and page geometry before replacing the original
PDF. No backup is retained. Click the progress indicator to cancel recognition
before the file is written.

Error `23` means Baidu IAM rejected the API key. Check that your Qianfan
ModelBuilder API key is active and covers the correct V2 application. Paste
the full key into the OCR settings. The plugin handles a copied `Bearer`
prefix and whitespace automatically.

When reporting an issue, include the page number, failed step and any displayed
error code or log ID. Keep the API key private.

## Local Data

Reading history is stored as a local JSON file inside Zotero's data directory.
The data is device-local and is used only to weight future random selections.

## Development

```bash
npm install
npm run test:unit
npx tsc --noEmit
npm run build
```

`npm run build` runs the plugin build, TypeScript validation, and unit tests.

## Documentation

- [中文使用说明](./doc/README-zhCN.md)
- [Development notes](./doc/DEVELOPMENT.md)
- [Changelog](./CHANGELOG.md)

## Links

- [GitHub repository](https://github.com/heimi98/zotero-random-read)
- [Issue tracker](https://github.com/heimi98/zotero-random-read/issues)
