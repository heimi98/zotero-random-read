import { getPref } from "../../utils/prefs";
import { recognizePage } from "./qianfan";
import { recognizeQianfanStructure, recognizeStudioPage } from "./studio";

export type OcrProvider = "qianfan" | "studio";

const models = {
  qianfan: [
    {
      id: "paddleocr-vl-1.8",
      name: "PaddleOCR-VL-1.8",
      description: "ocr-model-vl",
      recognize: recognizePage,
    },
    {
      id: "pp-structurev3",
      name: "PP-StructureV3",
      description: "ocr-model-structure",
      recognize: recognizeQianfanStructure,
    },
  ],
  studio: [
    {
      id: "PP-StructureV3",
      name: "PP-StructureV3",
      description: "ocr-model-structure",
      recognize: recognizeStudioPage,
    },
    {
      id: "PaddleOCR-VL-1.8",
      name: "PaddleOCR-VL-1.8",
      description: "ocr-model-vl",
      recognize: recognizeStudioPage,
    },
  ],
} as const;

export function getOcrProvider(): OcrProvider {
  return getPref("ocrProvider") === "studio" ? "studio" : "qianfan";
}

export function getOcrModels(provider: OcrProvider) {
  return models[provider];
}

export function getOcrModel(provider: OcrProvider) {
  const id = getPref(provider === "studio" ? "ocrStudioModel" : "ocrModel");
  return (
    models[provider].find((model) => model.id === id) ?? models[provider][0]
  );
}
