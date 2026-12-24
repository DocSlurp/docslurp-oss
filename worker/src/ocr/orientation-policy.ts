const OCR_ORIENTATION_POLICY = "pp-lcnet-quarter-turn@4:af9a0a4f317ff0709ce752067807f819cb15d883f8ecad89f28df1c6ee2d9c92";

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
