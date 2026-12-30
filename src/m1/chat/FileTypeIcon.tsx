import {
  FileArchive,
  FileCode2,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileText,
  Folder
} from "lucide-react";
import { fileTypeInfo } from "./fileLanguage";

/** One file-type mark. Shape carries the type; the accent only sharpens code. */
export function FileTypeIcon({
  name,
  isDir,
  className = "h-4 w-4 shrink-0"
}: {
  name: string;
  isDir: boolean;
  className?: string;
}) {
  if (isDir) {
    return (
      <Folder className={`${className} text-m1-ink-3`} aria-hidden="true" strokeWidth={1.75} />
    );
  }

  const info = fileTypeInfo(name);
  const tone =
    info.family === "code" || info.family === "json" ? "text-m1-signal-text" : "text-m1-ink-3";
  const Icon =
    info.family === "json"
      ? FileJson
      : info.family === "code"
        ? FileCode2
        : info.family === "image"
          ? FileImage
          : info.family === "pdf"
            ? FileText
            : info.family === "data"
              ? FileSpreadsheet
              : info.family === "other" && info.label === "ZIP"
                ? FileArchive
                : FileText;

  return <Icon className={`${className} ${tone}`} aria-hidden="true" strokeWidth={1.75} />;
}
