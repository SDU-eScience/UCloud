import {expect, test} from "@playwright/test";
import {User, Resources, Applications, Runs, Components, Terminal, testCtx, Project, Rows} from "./shared";
import {default as pAndP} from "./provider_and_products.json" with {type: "json"};
import {default as data} from "./test_data.json" with {type: "json"};
const PRODUCTS = pAndP.find(it => it.location_origin === data.location_origin)!.products_used_in_tests;

test.beforeEach(async ({page}, testInfo) => {
    if (data.login_cookie) {
        await page.context().addCookies([data.login_cookie]);
    }
    const args = testCtx(testInfo.titlePath);
    await User.loginDirect(page, args.user);
    if (args.projectName) await Project.changeTo(page, args.projectName);
});


const {PublicLinks, IPs, SSHKeys} = Resources;

test.describe("Project PI", () => {
        test.describe("Public links - check public links work", () => {
            test("Create public link, view properties, delete", async ({page}) => {
                const publicLinkName = await PublicLinks.createNew(page);
                await Resources.open(page, publicLinkName);
                await expect(page.locator("b").filter({hasText: "ID:"})).toHaveCount(1);
                await expect(page.locator("b").filter({hasText: "Product:"})).toHaveCount(1);
                await expect(page.locator("b").filter({hasText: "Created by:"})).toHaveCount(1);
                await expect(page.locator("b").filter({hasText: "Created at:"})).toHaveCount(1);
                await page.goBack();
                await PublicLinks.delete(page, publicLinkName);
            });


            test("interface(s) connectivity", async ({page}) => {
                const publicLinkName = await PublicLinks.createNew(page);
                await Applications.openAppBySearch(page, Applications.AppNames.TestApplication);
                await Components.selectAvailableMachineType(page);
                await Runs.JobResources.addPublicLink(page, publicLinkName);
                await Runs.submitAndWaitForRunning(page);

                const interfacePage = page.waitForEvent("popup");
                await page.getByRole("link", {name: "Open interface", exact: true}).click();
                const followedInterface = await interfacePage;
                await followedInterface.getByText("Directory listing for /").hover();
                await followedInterface.close();

                await page.getByRole("button", {name: "View"}).first().click();
                const publicLinkPagePromise = page.waitForEvent("popup");
                await page.getByRole("link", {name: publicLinkName, exact: false}).click();
                const followedPublicLink = await publicLinkPagePromise;
                await followedPublicLink.getByText("Directory listing for /").hover();
                await followedPublicLink.close();

                await page.keyboard.press("Escape");

                await Runs.terminateViewedRun(page, {waitForUi: false});

                await Resources.goTo(page, "Links");
                await PublicLinks.delete(page, publicLinkName);
            });
        });

        /* Resources.IPs */
        test("Public IPs - check public IPs work", async ({page}) => {
            if (PRODUCTS.public_ip == null) test.skip();
            const publicIp = await IPs.createNew(page);
            await Rows.actionByRowTitle(page, publicIp, "dblclick");

            await Applications.goToApplications(page);
            await Applications.openAppBySearch(page, "Test application");
            await Components.selectAvailableMachineType(page);
            await Runs.JobResources.addPublicIP(page, publicIp);
            await Runs.submitAndWaitForRunning(page);
            await page.getByText(`Successfully attached the following IP addresses: ${publicIp}`).hover();
            await Runs.terminateViewedRun(page, {waitForUi: false});
            await Resources.goTo(page, "IP addresses");
            await IPs.delete(page, publicIp);
        });

        test("Create ssh key, delete ssh key", async ({page}) => {
            await Resources.goTo(page, "SSH keys");
            const sshkey = await SSHKeys.createNew(page);
            await expect(page.getByText(sshkey)).toHaveCount(1);
            await SSHKeys.delete(page, sshkey);
            await expect(page.getByText(sshkey)).toHaveCount(0);
        });

        test("SSH - check SSH connections work", async ({page}) => {
            await Resources.goTo(page, "SSH keys");
            const sshkey = await SSHKeys.createNew(page);
            await Applications.openAppBySearch(page, "Test application");
            await Components.selectAvailableMachineType(page);
            await Runs.JobResources.toggleEnableSSHServer(page);
            const jobname = Runs.newJobName();
            await Runs.setJobTitle(page, jobname);
            await Runs.submitAndWaitForRunning(page);

            // check for tab that contains ssh
            await page.getByText("CPU utilization").waitFor();
            await page.getByRole("link", {name: /ssh/}).waitFor();
            const terminalPage = await Runs.openTerminal(page);

            await Terminal.enterCmd(terminalPage, "cat /etc/ucloud/ssh/authorized_keys.ucloud");
            await expect(terminalPage.getByText(Resources.SSHKeys.DefaultSSHKey).first()).toBeVisible();
            await terminalPage.close();

            await Runs.terminateViewedRun(page, {waitForUi: false});

            await Resources.goTo(page, "SSH keys");
            await SSHKeys.delete(page, sshkey);

        });
});
