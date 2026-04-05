#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as actualApi from "@actual-app/api";
import * as fs from "fs";
import * as path from "path";

// Load environment variables from .env file
const envPath = path.join(path.dirname(new URL(import.meta.url).pathname), "..", ".env");
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, "utf-8");
  for (const line of envContent.split("\n")) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith("#")) {
      const [key, ...valueParts] = trimmed.split("=");
      if (key && valueParts.length > 0) {
        process.env[key.trim()] = valueParts.join("=").trim();
      }
    }
  }
}

const ACTUAL_SERVER_URL = process.env.ACTUAL_SERVER_URL || "http://localhost:5006";
const ACTUAL_PASSWORD = process.env.ACTUAL_PASSWORD || "";
const ACTUAL_SYNC_ID = process.env.ACTUAL_SYNC_ID || "";
const ACTUAL_ENCRYPTION_PASSWORD = process.env.ACTUAL_ENCRYPTION_PASSWORD || "";

// Home equity configuration
const HOME_PURCHASE_PRICE = parseFloat(process.env.HOME_PURCHASE_PRICE || "0");
const HOME_INITIAL_LOAN = parseFloat(process.env.HOME_INITIAL_LOAN || "0");
const HOME_VALUE_ACCOUNT = process.env.HOME_VALUE_ACCOUNT || "Home Value";
const HOME_LOAN_ACCOUNT = process.env.HOME_LOAN_ACCOUNT || "Home Loan";

let initialized = false;

// Type definitions for Actual API responses (loose typing due to API)
interface BudgetCategory {
  id: string;
  name: string;
  budgeted?: number;
  spent?: number;
  balance?: number;
}

interface BudgetGroup {
  id: string;
  name: string;
  categories: BudgetCategory[];
}

interface BudgetMonth {
  categoryGroups: BudgetGroup[];
}

interface Category {
  id: string;
  name: string;
  group_id?: string;
  is_income?: boolean;
}

interface CategoryGroup {
  id: string;
  name: string;
}

interface Account {
  id: string;
  name: string;
  closed?: boolean;
}

interface Payee {
  id: string;
  name: string;
  transfer_acct?: string;
}

interface Transaction {
  id: string;
  date: string;
  amount?: number;
  category?: string;
  payee?: string;
  notes?: string;
  imported_payee?: string;
  transfer_id?: string;
}

// Initialize connection to Actual Budget
async function initActual(): Promise<void> {
  if (initialized) return;

  const dataDir = "/tmp/actual-mcp-data";
  fs.mkdirSync(dataDir, { recursive: true });

  await actualApi.init({
    serverURL: ACTUAL_SERVER_URL,
    password: ACTUAL_PASSWORD,
    dataDir,
  });

  if (!ACTUAL_SYNC_ID) {
    throw new Error("ACTUAL_SYNC_ID must be set");
  }

  await actualApi.downloadBudget(ACTUAL_SYNC_ID, {
    password: ACTUAL_ENCRYPTION_PASSWORD || undefined,
  });

  initialized = true;
  console.error("Connected to Actual Budget server");
}

// Ensure we're connected before any operation
async function ensureConnected(): Promise<void> {
  if (!initialized) {
    await initActual();
  }
  await actualApi.sync();
}

// Format currency (Actual uses integers, divide by 100)
function formatCurrency(amount: number): string {
  return `$${(amount / 100).toFixed(2)}`;
}

// Get current month in YYYY-MM format
function getCurrentMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

// Create the MCP server
const server = new McpServer({
  name: "actual-budget",
  version: "1.0.0",
});

// Tool: Get current month budget overview
server.registerTool(
  "get_budget",
  {
    description: "Get the current month's budget overview showing budgeted vs spent for each category",
    inputSchema: {},
  },
  async () => {
    try {
      await ensureConnected();

      const month = getCurrentMonth();
      const budget = await actualApi.getBudgetMonth(month) as unknown as BudgetMonth;
      const categories = await actualApi.getCategories() as Category[];

      // Build category metadata lookup
      const catMap: Record<string, Category> = {};
      for (const cat of categories) {
        catMap[cat.id] = cat;
      }

      const lines: string[] = [`Budget for ${month}`, "=".repeat(40)];

      for (const group of budget.categoryGroups) {
        lines.push(`\n## ${group.name}`);
        for (const cat of group.categories) {
          const budgeted = cat.budgeted || 0;
          const spent = cat.spent || 0;
          const balance = cat.balance || 0;
          const meta = catMap[cat.id];

          if (meta?.is_income) continue; // Skip income categories in expense view

          lines.push(
            `  ${cat.name}: Budgeted ${formatCurrency(budgeted)} | Spent ${formatCurrency(Math.abs(spent))} | Balance ${formatCurrency(balance)}`
          );
        }
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// Tool: Get budget for a specific month
server.registerTool(
  "get_budget_month",
  {
    description: "Get budget data for a specific month",
    inputSchema: {
      month: z.string().describe("Month in YYYY-MM format (e.g., 2026-02)"),
    },
  },
  async ({ month }) => {
    try {
      await ensureConnected();

      const budget = await actualApi.getBudgetMonth(month) as unknown as BudgetMonth;

      const lines: string[] = [`Budget for ${month}`, "=".repeat(40)];

      for (const group of budget.categoryGroups) {
        lines.push(`\n## ${group.name}`);
        for (const cat of group.categories) {
          const budgeted = cat.budgeted || 0;
          const spent = cat.spent || 0;
          const balance = cat.balance || 0;

          lines.push(
            `  ${cat.name}: Budgeted ${formatCurrency(budgeted)} | Spent ${formatCurrency(Math.abs(spent))} | Balance ${formatCurrency(balance)}`
          );
        }
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// Tool: Get all categories
server.registerTool(
  "get_categories",
  {
    description: "Get all budget categories with their groups",
    inputSchema: {},
  },
  async () => {
    try {
      await ensureConnected();

      const categories = await actualApi.getCategories() as Category[];
      const categoryGroups = await actualApi.getCategoryGroups() as CategoryGroup[];

      // Group categories by their group
      const groupMap: Record<string, string> = {};
      for (const group of categoryGroups) {
        groupMap[group.id] = group.name;
      }

      const grouped: Record<string, string[]> = {};
      for (const cat of categories) {
        const groupName = cat.group_id ? (groupMap[cat.group_id] || "Ungrouped") : "Ungrouped";
        if (!grouped[groupName]) grouped[groupName] = [];
        grouped[groupName].push(`${cat.name}${cat.is_income ? " (income)" : ""}`);
      }

      const lines: string[] = ["Categories", "=".repeat(40)];
      for (const [group, cats] of Object.entries(grouped)) {
        lines.push(`\n## ${group}`);
        for (const cat of cats) {
          lines.push(`  - ${cat}`);
        }
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// Tool: Get all accounts
server.registerTool(
  "get_accounts",
  {
    description: "Get all accounts with their current balances",
    inputSchema: {},
  },
  async () => {
    try {
      await ensureConnected();

      const accounts = await actualApi.getAccounts() as Account[];

      const lines: string[] = ["Accounts", "=".repeat(40)];

      for (const account of accounts) {
        if (account.closed) continue;
        const balance = await actualApi.getAccountBalance(account.id);
        lines.push(`${account.name}: ${formatCurrency(balance)}`);
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// Tool: Get transactions
server.registerTool(
  "get_transactions",
  {
    description: "Get transactions for a specific account within a date range",
    inputSchema: {
      accountName: z.string().describe("Name of the account (e.g., 'ING Everyday', 'Offset')"),
      startDate: z.string().describe("Start date in YYYY-MM-DD format"),
      endDate: z.string().describe("End date in YYYY-MM-DD format"),
    },
  },
  async ({ accountName, startDate, endDate }) => {
    try {
      await ensureConnected();

      const accounts = await actualApi.getAccounts() as Account[];
      const account = accounts.find(
        (a) => a.name.toLowerCase() === accountName.toLowerCase()
      );

      if (!account) {
        return {
          content: [{ type: "text" as const, text: `Account '${accountName}' not found. Available accounts: ${accounts.map((a) => a.name).join(", ")}` }],
        };
      }

      const transactions = await actualApi.getTransactions(account.id, startDate, endDate) as Transaction[];
      const categories = await actualApi.getCategories() as Category[];
      const payees = await actualApi.getPayees() as Payee[];

      const catMap: Record<string, string> = {};
      for (const cat of categories) {
        catMap[cat.id] = cat.name;
      }

      const payeeMap: Record<string, string> = {};
      for (const p of payees) {
        payeeMap[p.id] = p.name;
      }

      const lines: string[] = [
        `Transactions for ${account.name}`,
        `${startDate} to ${endDate}`,
        "=".repeat(50),
      ];

      let total = 0;
      for (const tx of transactions) {
        const category = tx.category ? catMap[tx.category] || "Unknown" : "Uncategorized";
        const amount = tx.amount || 0;
        total += amount;
        const payeeName = (tx.payee ? payeeMap[tx.payee] : null) || tx.imported_payee || tx.notes || "";
        lines.push(
          `${tx.date} | ${formatCurrency(amount).padStart(10)} | ${category.padEnd(20)} | ${payeeName}`
        );
      }

      lines.push("=".repeat(50));
      lines.push(`Total: ${formatCurrency(total)} (${transactions.length} transactions)`);

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// Tool: Get spending by category over time
server.registerTool(
  "get_spending_history",
  {
    description: "Get spending history by category for the last N months",
    inputSchema: {
      months: z.number().min(1).max(24).default(6).describe("Number of months to look back (default: 6, max: 24)"),
      categoryName: z.string().optional().describe("Optional: filter to a specific category name"),
    },
  },
  async ({ months = 6, categoryName }) => {
    try {
      await ensureConnected();

      const categories = await actualApi.getCategories() as Category[];

      // Find category if specified
      let targetCategoryId: string | null = null;
      if (categoryName) {
        const cat = categories.find(
          (c) => c.name.toLowerCase() === categoryName.toLowerCase()
        );
        if (!cat) {
          return {
            content: [{ type: "text" as const, text: `Category '${categoryName}' not found. Available: ${categories.map((c) => c.name).join(", ")}` }],
          };
        }
        targetCategoryId = cat.id;
      }

      // Get budget data for each month
      const now = new Date();
      const monthlyData: Record<string, Record<string, number>> = {};

      for (let i = 0; i < months; i++) {
        const date = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const monthStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;

        try {
          const budget = await actualApi.getBudgetMonth(monthStr) as unknown as BudgetMonth;
          monthlyData[monthStr] = {};

          for (const group of budget.categoryGroups) {
            for (const cat of group.categories) {
              if (targetCategoryId && cat.id !== targetCategoryId) continue;
              const spent = Math.abs(cat.spent || 0);
              if (spent > 0) {
                monthlyData[monthStr][cat.name] = spent;
              }
            }
          }
        } catch {
          // Month might not exist
        }
      }

      // Format output
      const lines: string[] = [
        targetCategoryId ? `Spending History: ${categoryName}` : "Spending History by Category",
        `Last ${months} months`,
        "=".repeat(50),
      ];

      // Sort months chronologically
      const sortedMonths = Object.keys(monthlyData).sort();

      if (targetCategoryId && categoryName) {
        // Single category view - show month by month
        for (const month of sortedMonths) {
          const spent = monthlyData[month][categoryName] || 0;
          lines.push(`${month}: ${formatCurrency(spent)}`);
        }
      } else {
        // All categories - aggregate across months
        const totals: Record<string, number> = {};
        for (const month of sortedMonths) {
          for (const [cat, spent] of Object.entries(monthlyData[month])) {
            totals[cat] = (totals[cat] || 0) + spent;
          }
        }

        // Sort by total spending
        const sorted = Object.entries(totals).sort((a, b) => b[1] - a[1]);
        for (const [cat, total] of sorted.slice(0, 20)) {
          const avg = total / months;
          lines.push(`${cat}: ${formatCurrency(total)} total (${formatCurrency(avg)}/mo avg)`);
        }
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// Tool: Get discretionary spending summary
server.registerTool(
  "get_discretionary_spending",
  {
    description: "Get discretionary spending for the current month against the $1,215 cap",
    inputSchema: {},
  },
  async () => {
    try {
      await ensureConnected();

      const month = getCurrentMonth();
      const budget = await actualApi.getBudgetMonth(month) as unknown as BudgetMonth;

      // Categories that count as discretionary
      const discretionaryCategories = [
        "discretionary spending",  // Luke's actual category
        "discretionary",
        "entertainment",
        "dining out",
        "shopping",
        "hobbies",
        "personal",
        "subscriptions",
        "alcohol",
        "coffee",
        "clothing",
        "electronics",
        "gifts",
        "recreation",
      ];

      const lines: string[] = [
        `Discretionary Spending - ${month}`,
        "=".repeat(40),
        "",
      ];

      let totalDiscretionary = 0;
      const breakdown: { name: string; spent: number }[] = [];

      for (const group of budget.categoryGroups) {
        for (const cat of group.categories) {
          const catNameLower = cat.name.toLowerCase();
          const isDiscretionary = discretionaryCategories.some((d) =>
            catNameLower.includes(d)
          );

          if (isDiscretionary) {
            const spent = Math.abs(cat.spent || 0);
            totalDiscretionary += spent;
            if (spent > 0) {
              breakdown.push({ name: cat.name, spent });
            }
          }
        }
      }

      const cap = 121500; // $1,215 in cents
      const remaining = cap - totalDiscretionary;
      const percentUsed = (totalDiscretionary / cap) * 100;

      // Sort breakdown by spent
      breakdown.sort((a, b) => b.spent - a.spent);

      for (const { name, spent } of breakdown) {
        lines.push(`  ${name}: ${formatCurrency(spent)}`);
      }

      lines.push("");
      lines.push("-".repeat(40));
      lines.push(`Total Discretionary: ${formatCurrency(totalDiscretionary)}`);
      lines.push(`Monthly Cap: ${formatCurrency(cap)}`);
      lines.push(`Remaining: ${formatCurrency(remaining)}`);
      lines.push(`Used: ${percentUsed.toFixed(1)}%`);

      if (remaining < 0) {
        lines.push("");
        lines.push(`⚠️  OVER BUDGET by ${formatCurrency(Math.abs(remaining))}`);
      } else if (percentUsed > 80) {
        lines.push("");
        lines.push(`⚠️  Warning: ${percentUsed.toFixed(0)}% of discretionary budget used`);
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// Tool: Add a transaction
server.registerTool(
  "add_transaction",
  {
    description: "Add a new transaction to an account",
    inputSchema: {
      accountName: z.string().describe("Name of the account (e.g., 'Offset', 'Credit Card (ANZ)')"),
      date: z.string().describe("Transaction date in YYYY-MM-DD format"),
      amount: z.number().describe("Amount in dollars (negative for expenses, positive for income)"),
      payee: z.string().describe("Payee/merchant name"),
      categoryName: z.string().optional().describe("Category name (e.g., 'Groceries', 'Discretionary Spending')"),
      notes: z.string().optional().describe("Optional notes for the transaction"),
    },
  },
  async ({ accountName, date, amount, payee, categoryName, notes }) => {
    try {
      await ensureConnected();

      // Find account by name
      const accounts = await actualApi.getAccounts() as Account[];
      const account = accounts.find(
        (a) => a.name.toLowerCase() === accountName.toLowerCase()
      );

      if (!account) {
        return {
          content: [{ type: "text" as const, text: `Account '${accountName}' not found. Available accounts: ${accounts.filter(a => !a.closed).map((a) => a.name).join(", ")}` }],
        };
      }

      // Find category by name if provided
      let categoryId: string | undefined;
      if (categoryName) {
        const categories = await actualApi.getCategories() as Category[];
        const category = categories.find(
          (c) => c.name.toLowerCase() === categoryName.toLowerCase()
        );
        if (!category) {
          return {
            content: [{ type: "text" as const, text: `Category '${categoryName}' not found. Available categories: ${categories.map((c) => c.name).join(", ")}` }],
          };
        }
        categoryId = category.id;
      }

      // Convert dollars to cents (Actual uses integers)
      const amountInCents = Math.round(amount * 100);

      // Create the transaction
      const transaction = {
        account: account.id,
        date,
        amount: amountInCents,
        payee_name: payee,
        category: categoryId,
        notes: notes || undefined,
      };

      await actualApi.importTransactions(account.id, [transaction]);
      await actualApi.sync();

      const absAmount = Math.abs(amount);
      const type = amount < 0 ? "expense" : "income";

      return {
        content: [{ type: "text" as const, text: `Transaction added:\n  Account: ${account.name}\n  Date: ${date}\n  Amount: $${absAmount.toFixed(2)} (${type})\n  Payee: ${payee}${categoryName ? `\n  Category: ${categoryName}` : ""}${notes ? `\n  Notes: ${notes}` : ""}` }],
      };
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// Tool: Update a transaction's category
server.registerTool(
  "categorize_transaction",
  {
    description: "Update the category of an existing transaction by searching for it",
    inputSchema: {
      accountName: z.string().describe("Name of the account"),
      date: z.string().describe("Transaction date in YYYY-MM-DD format"),
      amountApprox: z.number().describe("Approximate amount in dollars (will find closest match)"),
      categoryName: z.string().describe("New category name to assign"),
    },
  },
  async ({ accountName, date, amountApprox, categoryName }) => {
    try {
      await ensureConnected();

      // Find account
      const accounts = await actualApi.getAccounts() as Account[];
      const account = accounts.find(
        (a) => a.name.toLowerCase() === accountName.toLowerCase()
      );

      if (!account) {
        return {
          content: [{ type: "text" as const, text: `Account '${accountName}' not found.` }],
        };
      }

      // Find category
      const categories = await actualApi.getCategories() as Category[];
      const category = categories.find(
        (c) => c.name.toLowerCase() === categoryName.toLowerCase()
      );

      if (!category) {
        return {
          content: [{ type: "text" as const, text: `Category '${categoryName}' not found.` }],
        };
      }

      // Get transactions for that date
      const transactions = await actualApi.getTransactions(account.id, date, date) as Transaction[];

      if (transactions.length === 0) {
        return {
          content: [{ type: "text" as const, text: `No transactions found on ${date} in ${account.name}.` }],
        };
      }

      // Find closest match by amount
      const targetAmount = Math.round(amountApprox * 100);
      let closest = transactions[0];
      let closestDiff = Math.abs((closest.amount || 0) - targetAmount);

      for (const tx of transactions) {
        const diff = Math.abs((tx.amount || 0) - targetAmount);
        if (diff < closestDiff) {
          closest = tx;
          closestDiff = diff;
        }
      }

      // Update the transaction
      await actualApi.updateTransaction(closest.id, {
        category: category.id,
      });
      await actualApi.sync();

      return {
        content: [{ type: "text" as const, text: `Transaction updated:\n  Date: ${closest.date}\n  Amount: ${formatCurrency(closest.amount || 0)}\n  New Category: ${categoryName}` }],
      };
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// Tool: Calculate Home Equity breakdown
server.registerTool(
  "get_home_equity",
  {
    description: "Calculate home equity breakdown: initial deposit, principal paid, and capital appreciation",
    inputSchema: {},
  },
  async () => {
    try {
      await ensureConnected();

      const accounts = await actualApi.getAccounts() as Account[];

      // Find home value and home loan accounts
      const homeValueAccount = accounts.find(
        (a) => a.name.toLowerCase() === HOME_VALUE_ACCOUNT.toLowerCase()
      );
      const homeLoanAccount = accounts.find(
        (a) => a.name.toLowerCase() === HOME_LOAN_ACCOUNT.toLowerCase()
      );

      if (!homeValueAccount) {
        return {
          content: [{ type: "text" as const, text: `Home value account '${HOME_VALUE_ACCOUNT}' not found.` }],
        };
      }
      if (!homeLoanAccount) {
        return {
          content: [{ type: "text" as const, text: `Home loan account '${HOME_LOAN_ACCOUNT}' not found.` }],
        };
      }

      // Get current balances
      const currentHomeValue = await actualApi.getAccountBalance(homeValueAccount.id);
      const currentLoanBalance = await actualApi.getAccountBalance(homeLoanAccount.id);

      // Convert from cents to dollars
      const homeValue = currentHomeValue / 100;
      const loanBalance = Math.abs(currentLoanBalance / 100);

      // Calculate equity components
      const initialDeposit = HOME_PURCHASE_PRICE - HOME_INITIAL_LOAN;
      const principalPaid = HOME_INITIAL_LOAN - loanBalance;
      const appreciation = homeValue - HOME_PURCHASE_PRICE;
      const totalEquity = homeValue - loanBalance;

      // Calculate percentages
      const depositPercent = (initialDeposit / totalEquity) * 100;
      const principalPercent = (principalPaid / totalEquity) * 100;
      const appreciationPercent = (appreciation / totalEquity) * 100;

      // Loan-to-value ratio
      const ltv = (loanBalance / homeValue) * 100;

      const lines: string[] = [
        "Home Equity Breakdown",
        "=".repeat(50),
        "",
        `🏠 Home Value:      ${formatCurrency(homeValue * 100)}`,
        `🏦 Loan Balance:    ${formatCurrency(loanBalance * 100)}`,
        `💰 Total Equity:    ${formatCurrency(totalEquity * 100)}`,
        "",
        "-".repeat(50),
        "",
        `📊 Equity Sources:`,
        `   Initial Deposit: ${formatCurrency(initialDeposit * 100).padStart(12)} (${depositPercent.toFixed(1)}%)`,
        `   Principal Paid:  ${formatCurrency(principalPaid * 100).padStart(12)} (${principalPercent.toFixed(1)}%)`,
        `   Appreciation:    ${formatCurrency(appreciation * 100).padStart(12)} (${appreciationPercent.toFixed(1)}%)`,
        "",
        "-".repeat(50),
        "",
        `📈 Purchase Price:  ${formatCurrency(HOME_PURCHASE_PRICE * 100)}`,
        `📉 Initial Loan:    ${formatCurrency(HOME_INITIAL_LOAN * 100)}`,
        `📊 LTV Ratio:       ${ltv.toFixed(1)}%`,
      ];

      // Add context
      if (appreciation > 0) {
        lines.push("");
        lines.push(`✅ Property has appreciated ${formatCurrency(appreciation * 100)} since purchase`);
      } else if (appreciation < 0) {
        lines.push("");
        lines.push(`⚠️  Property has depreciated ${formatCurrency(Math.abs(appreciation) * 100)} since purchase`);
      }

      if (ltv <= 80) {
        lines.push(`✅ LTV below 80% - no LMI required on refinance`);
      } else {
        const equityNeeded = loanBalance - (homeValue * 0.8);
        lines.push(`📍 Need ${formatCurrency(equityNeeded * 100)} more equity to reach 80% LTV`);
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// Tool: Calculate Age of Money (YNAB-style)
server.registerTool(
  "get_age_of_money",
  {
    description: "Calculate the Age of Money metric (YNAB-style) - how many days on average money sits before being spent",
    inputSchema: {
      lookbackDays: z.number().min(30).max(365).default(90).describe("Days of transaction history to analyze (default: 90)"),
    },
  },
  async ({ lookbackDays = 90 }) => {
    try {
      await ensureConnected();

      const accounts = await actualApi.getAccounts() as Account[];
      const endDate = new Date().toISOString().split("T")[0];
      const startDate = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000).toISOString().split("T")[0];

      // Collect all transactions from non-closed accounts
      const allTransactions: Transaction[] = [];
      for (const account of accounts) {
        if (account.closed) continue;
        const txs = await actualApi.getTransactions(account.id, startDate, endDate) as Transaction[];
        allTransactions.push(...txs);
      }

      // Separate inflows and outflows, sort by date
      const inflows: { date: Date; amount: number; remaining: number }[] = [];
      const outflows: { date: Date; amount: number }[] = [];

      for (const tx of allTransactions) {
        // Skip transfers between accounts
        if (tx.transfer_id) continue;

        const amount = tx.amount || 0;
        const date = new Date(tx.date);

        if (amount > 0) {
          // Inflow (income)
          inflows.push({ date, amount, remaining: amount });
        } else if (amount < 0) {
          // Outflow (expense)
          outflows.push({ date, amount: Math.abs(amount) });
        }
      }

      // Sort chronologically
      inflows.sort((a, b) => a.date.getTime() - b.date.getTime());
      outflows.sort((a, b) => a.date.getTime() - b.date.getTime());

      if (inflows.length === 0 || outflows.length === 0) {
        return {
          content: [{ type: "text" as const, text: "Not enough transaction data to calculate Age of Money." }],
        };
      }

      // FIFO matching: for each outflow, consume from oldest inflows
      const ages: number[] = [];
      let inflowIndex = 0;

      for (const outflow of outflows) {
        let amountToMatch = outflow.amount;

        while (amountToMatch > 0 && inflowIndex < inflows.length) {
          const inflow = inflows[inflowIndex];

          if (inflow.remaining <= 0) {
            inflowIndex++;
            continue;
          }

          const matchAmount = Math.min(amountToMatch, inflow.remaining);
          const ageDays = Math.floor((outflow.date.getTime() - inflow.date.getTime()) / (1000 * 60 * 60 * 24));

          // Only count positive ages (money received before spent)
          if (ageDays >= 0) {
            // Weight by amount matched
            for (let i = 0; i < Math.ceil(matchAmount / 100); i++) {
              ages.push(ageDays);
            }
          }

          inflow.remaining -= matchAmount;
          amountToMatch -= matchAmount;

          if (inflow.remaining <= 0) {
            inflowIndex++;
          }
        }
      }

      if (ages.length === 0) {
        return {
          content: [{ type: "text" as const, text: "Could not calculate Age of Money - check transaction data." }],
        };
      }

      // Calculate average age
      const averageAge = Math.round(ages.reduce((sum, age) => sum + age, 0) / ages.length);

      // Get recent trend (last 10 outflows vs overall)
      const recentAges = ages.slice(-100);
      const recentAverage = Math.round(recentAges.reduce((sum, age) => sum + age, 0) / recentAges.length);

      const lines: string[] = [
        "Age of Money",
        "=".repeat(40),
        "",
        `📊 Average Age: ${averageAge} days`,
        `📈 Recent Trend: ${recentAverage} days`,
        "",
        `Based on ${lookbackDays} days of transactions`,
        `Analyzed ${outflows.length} outflows against ${inflows.length} inflows`,
        "",
      ];

      // Interpretation
      if (averageAge < 14) {
        lines.push("⚠️  Living paycheck to paycheck (< 2 weeks)");
      } else if (averageAge < 30) {
        lines.push("📍 Getting ahead, but still tight (2-4 weeks)");
      } else if (averageAge < 60) {
        lines.push("✅ Comfortable buffer (1-2 months ahead)");
      } else {
        lines.push("🎯 Strong financial position (2+ months ahead)");
      }

      if (recentAverage > averageAge + 5) {
        lines.push("📈 Trend: Improving!");
      } else if (recentAverage < averageAge - 5) {
        lines.push("📉 Trend: Declining - watch spending");
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// Main entry point
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Actual Budget MCP Server running on stdio");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
