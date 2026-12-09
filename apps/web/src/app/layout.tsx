import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Multi-Vendor Commerce Storefront & Vendor Console",
  description: "Multi-tenant BDT/USD checkout, order confirmation, and vendor settlement console.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
