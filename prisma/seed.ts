import prisma from "../lib/db";
import { hashPassword, encryptTargetPassword } from "../lib/crypto";

async function main() {
  const adminEmail = "rohitsagarksg@gmail.com";
  const adminPassword = "Rohit@40014";
  const hashedAdminPassword = await hashPassword(adminPassword);

  // Remove legacy default admin if present
  await prisma.user.deleteMany({
    where: { email: "admin@himachalpradeshlive.com" },
  });

  const xpr3tPass = "Sagar@301089";
  const hashedXpr3tPass = await hashPassword(xpr3tPass);
  const encryptedXpr3tPass = encryptTargetPassword(xpr3tPass);

  // Upsert Master Admin account
  const admin = await prisma.user.upsert({
    where: { email: adminEmail },
    update: {
      portalPassword: hashedAdminPassword,
      role: "admin",
      xpr3tUsername: "XP71457513",
      xpr3tPassword: hashedXpr3tPass,
      encryptedPassword: encryptedXpr3tPass,
    },
    create: {
      email: adminEmail,
      portalPassword: hashedAdminPassword,
      role: "admin",
      xpr3tUsername: "XP71457513",
      xpr3tPassword: hashedXpr3tPass,
      encryptedPassword: encryptedXpr3tPass,
      status: "active",
    },
  });

  console.log(`[Seed] Master Admin ready: ${admin.email}`);
}

main()
  .catch((e) => {
    console.error("[Seed] Error:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
