import { AppState, DEFAULT_PERMISSIONS, deepClone } from "./types";

const opt = (id: string, name: string) => ({ id, name });

export function seedState(): AppState {
  const categories = [opt("cat-filters", "Filters"), opt("cat-brakes", "Brakes"), opt("cat-electrical", "Electrical"), opt("cat-engine", "Engine"), opt("cat-fluids", "Fluids")];
  const units = [opt("unit-ea", "ea"), opt("unit-case", "case"), opt("unit-gal", "gal"), opt("unit-ft", "ft")];
  const suppliers = [opt("sup-napa", "NAPA"), opt("sup-fleetpride", "FleetPride"), opt("sup-dealer", "Dealer")];
  const customers = [opt("cus-walkin", "Walk-in"), opt("cus-fleet-a", "Fleet A"), opt("cus-fleet-b", "Fleet B")];
  const locations = [
    { id: "loc-bin-a1", code: "BIN-A1", name: "Filter shelf" },
    { id: "loc-bin-b2", code: "BIN-B2", name: "Brake bay" },
    { id: "loc-bin-c1", code: "BIN-C1", name: "Electrical cage" },
    { id: "loc-truck1", code: "TRUCK-1", name: "Service truck 1" },
  ];
  const parts = [
    { id: "p1", partNumber: "FLT-OIL-100", barcode: "012345678905", description: "Oil filter, spin-on", categoryId: "cat-filters", unitId: "unit-ea", supplierId: "sup-napa", cost: 14.5, reorderPoint: 6, leadTimeDays: 2 },
    { id: "p2", partNumber: "BRK-PAD-220", barcode: "036000291452", description: "Brake pad set, front", categoryId: "cat-brakes", unitId: "unit-ea", supplierId: "sup-fleetpride", cost: 68, reorderPoint: 2, leadTimeDays: 3 },
    { id: "p3", partNumber: "ALT-12V-160", barcode: "070847500123", description: "Alternator 12V 160A", categoryId: "cat-electrical", unitId: "unit-ea", supplierId: "sup-dealer", cost: 289, reorderPoint: 1, leadTimeDays: 5 },
    { id: "p4", partNumber: "OIL-15W40-GAL", barcode: "021496720118", description: "Engine oil 15W-40", categoryId: "cat-fluids", unitId: "unit-gal", supplierId: "sup-napa", cost: 19.25, reorderPoint: 10, leadTimeDays: 2 },
    { id: "p5", partNumber: "BLT-SERP-8PK", barcode: "025082123456", description: "Serpentine belt 8PK", categoryId: "cat-engine", unitId: "unit-ea", supplierId: "sup-fleetpride", cost: 42, reorderPoint: 2, leadTimeDays: 3 },
  ];
  const stock = [
    { partId: "p1", locationId: "loc-bin-a1", qty: 18 },
    { partId: "p2", locationId: "loc-bin-b2", qty: 4 },
    { partId: "p3", locationId: "loc-bin-c1", qty: 1 },
    { partId: "p4", locationId: "loc-bin-a1", qty: 24 },
    { partId: "p5", locationId: "loc-bin-b2", qty: 3 },
    { partId: "p1", locationId: "loc-truck1", qty: 2 },
  ];
  const jobs = [
    { id: "j1", number: "RO-1042", customerId: "cus-fleet-a", status: "open" as const, note: "Unit 12 service" },
    { id: "j2", number: "RO-1043", customerId: "cus-walkin", status: "open" as const, note: "Brake noise" },
  ];
  return {
    businessName: "Demo Truck Repair (sample data)",
    members: [
      { id: "m1", name: "Mike", role: "owner", pin: "1111", active: true, hasPin: true },
      { id: "m2", name: "Sarah", role: "admin", pin: "2222", active: true, hasPin: true },
      { id: "m3", name: "Dana", role: "parts", pin: "3333", active: true, hasPin: true },
      { id: "m4", name: "Alex", role: "tech", pin: "5555", active: true, hasPin: true },
      { id: "m5", name: "Ben", role: "tech", pin: "6666", active: true, hasPin: true },
    ],
    categories, units, suppliers, customers, locations, parts, stock, jobs,
    jobLines: [
      { id: "jl1", jobId: "j1", partId: "p1", qtyPlanned: 2 },
      { id: "jl2", jobId: "j1", partId: "p4", qtyPlanned: 8 },
      { id: "jl3", jobId: "j2", partId: "p2", qtyPlanned: 1 },
      { id: "jl4", jobId: "j2", partId: "p3", qtyPlanned: 2 },
    ],
    movements: [],
    permissions: deepClone(DEFAULT_PERMISSIONS),
    allowNegative: false,
    defaultCategoryId: "cat-filters", defaultUnitId: "unit-ea",
  };
}
