const OCR_ORIENTATION_POLICY = "pp-lcnet-quarter-turn@2:bc9412fe8faad59239b0999c2ae8e0a11fb909bb52124597205bd84e0ade2ad1";

export function ocrOrientationEnabled(env: NodeJS.ProcessEnv): boolean {
  const value = env.DOCSLURP_OCR_NORMALIZE_ORIENTATION ?? "off";
  if (value !== "on" && value !== "off") {
    throw new Error("DOCSLURP_OCR_NORMALIZE_ORIENTATION must be on or off");
  }
  return value === "on";
}

/** The verified model digest and recipe version are part of the OCR retry identity. */
export function ocrOrientationPolicy(
  pdfShape: "scanned" | "mixed" | undefined,
  env: NodeJS.ProcessEnv,
): string | null {
  return ocrOrientationEnabled(env) && pdfShape === "scanned" ? OCR_ORIENTATION_POLICY : null;
}
