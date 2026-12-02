/**
 * Create a platform admin, or promote an existing user to one.
 *
 *   npm run platform-admin:create -- --email you@example.com [--name "Full Name"]
 *
 * Compiled into dist/, so it runs inside the production container. Options fall back
 * to SUPER_ADMIN_EMAIL / SUPER_ADMIN_NAME / SUPER_ADMIN_PASSWORD. A new user needs a
 * password: from SUPER_ADMIN_PASSWORD or typed at the hidden prompt (never a flag, so
 * it stays out of shell history). An existing user keeps their password unless
 * --reset-password is passed.
 */
import readline from 'readline';
import bcrypt from 'bcrypt';
import prisma from '../../lib/prisma';

const MIN_PASSWORD_LENGTH = 8;

type Options = {
    email?: string;
    name?: string;
    resetPassword: boolean;
};

const usage = () => {
    console.log(
        'Usage: npm run platform-admin:create -- --email <email> [--name <full name>] [--reset-password]'
    );
};

const parseArgs = (argv: string[]): Options => {
    const options: Options = { resetPassword: false };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        const eq = arg.indexOf('=');
        const flag = eq === -1 ? arg : arg.slice(0, eq);
        const inline = eq === -1 ? undefined : arg.slice(eq + 1);
        const value = () => inline ?? argv[++i];
        switch (flag) {
            case '--email':
                options.email = value();
                break;
            case '--name':
                options.name = value();
                break;
            case '--reset-password':
                options.resetPassword = true;
                break;
            case '--help':
            case '-h':
                usage();
                process.exit(0);
            default:
                console.error(`Unknown option: ${arg}`);
                usage();
                process.exit(1);
        }
    }
    return options;
};

const promptHidden = (question: string): Promise<string> =>
    new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
        const output = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
        let muted = false;
        output._writeToOutput = (s: string) => {
            if (!muted || s.includes('\n') || s.includes('\r')) {
                output.output.write(muted ? '\n' : s);
            }
        };
        rl.question(question, (answer) => {
            rl.close();
            resolve(answer);
        });
        muted = true;
    });

const readPassword = async (): Promise<string> => {
    const fromEnv = process.env.SUPER_ADMIN_PASSWORD?.trim();
    if (fromEnv) return fromEnv;
    if (!process.stdin.isTTY) {
        throw new Error('No password: set SUPER_ADMIN_PASSWORD or run in an interactive terminal (docker exec -it).');
    }
    const password = await promptHidden('Password: ');
    const confirm = await promptHidden('Confirm password: ');
    if (password !== confirm) throw new Error('Passwords do not match.');
    return password;
};

const run = async () => {
    const options = parseArgs(process.argv.slice(2));
    const email = (options.email ?? process.env.SUPER_ADMIN_EMAIL)?.trim().toLowerCase();
    const name = (options.name ?? process.env.SUPER_ADMIN_NAME)?.trim() || undefined;

    if (!email || !email.includes('@')) {
        console.error('Error: an email is required (--email or SUPER_ADMIN_EMAIL).');
        usage();
        process.exit(1);
    }

    const existing = await prisma.user.findUnique({ where: { email } });
    const needsPassword = !existing || options.resetPassword;
    let passwordHash: string | undefined;
    if (needsPassword) {
        const password = await readPassword();
        if (password.length < MIN_PASSWORD_LENGTH) {
            throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
        }
        passwordHash = await bcrypt.hash(password, 10);
    }

    if (existing) {
        await prisma.user.update({
            where: { email },
            data: {
                isSuperAdmin: true,
                emailVerifiedAt: existing.emailVerifiedAt ?? new Date(),
                ...(name ? { fullName: name } : {}),
                ...(passwordHash ? { passwordHash } : {}),
            },
        });
        console.log(
            `Promoted existing user "${email}" to platform admin${passwordHash ? ' and reset their password' : ''}.`
        );
        console.log('They must log out and back in to see /admin.');
    } else {
        await prisma.user.create({
            data: {
                email,
                passwordHash: passwordHash!,
                fullName: name ?? 'Platform Admin',
                isSuperAdmin: true,
                emailVerifiedAt: new Date(),
            },
        });
        console.log(`Created platform admin "${email}". Log in at /login and open /admin.`);
    }
};

run()
    .then(() => prisma.$disconnect())
    .catch(async (err) => {
        console.error(err instanceof Error ? `Error: ${err.message}` : err);
        await prisma.$disconnect();
        process.exit(1);
    });
