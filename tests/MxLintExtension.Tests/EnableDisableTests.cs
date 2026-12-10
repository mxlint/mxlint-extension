using com.cinaq.MxLintExtension.Core;
using MxLintExtension.Tests.Helpers;
using Xunit;

namespace MxLintExtension.Tests;

public class EnableDisableTests
{
    [Fact]
    public async Task ProjectWithoutConfig_IsDisabledAndNothingIsCreated()
    {
        using var fixture = new TestFixture();
        var mxlint = new MxLint(fixture.Model, fixture.LogService);

        Assert.False(mxlint.IsEnabled());
        Assert.True(await mxlint.Lint());
        await mxlint.GetUiSettings();
        await mxlint.SaveUiSettings(diff: false);
        await mxlint.GetBookmarkedIds();
        await mxlint.SaveBookmarkedIds(new[] { "doc" });

        Assert.Empty(Directory.EnumerateFileSystemEntries(fixture.ProjectDir));
    }

    [Fact]
    public async Task ExistingConfigWithoutEnabledFlag_IsEnabled()
    {
        using var fixture = new TestFixture();
        await File.WriteAllTextAsync(fixture.ConfigPath, "modelsource: modelsource\n");

        Assert.True(new MxLint(fixture.Model, fixture.LogService).IsEnabled());
    }

    [Fact]
    public async Task Enable_CreatesConfig_AndDisableKeepFiles_SetsEnabledFalse()
    {
        using var fixture = new TestFixture();
        var mxlint = new MxLint(fixture.Model, fixture.LogService);

        await mxlint.Enable();
        Assert.True(File.Exists(fixture.ConfigPath));
        Assert.True(mxlint.IsEnabled());

        await mxlint.Disable(removeFiles: false);
        Assert.True(File.Exists(fixture.ConfigPath));
        Assert.Contains("enabled: false", await File.ReadAllTextAsync(fixture.ConfigPath));
        Assert.False(mxlint.IsEnabled());

        await mxlint.Enable();
        Assert.True(mxlint.IsEnabled());
    }

    [Fact]
    public async Task DisableRemoveFiles_DeletesMxLintFiles_AndKeepsOtherProjectFiles()
    {
        using var fixture = new TestFixture();
        var mxlint = new MxLint(fixture.Model, fixture.LogService);
        await mxlint.Enable();
        var modelsource = Directory.CreateDirectory(Path.Combine(fixture.ProjectDir, "modelsource")).FullName;
        await File.WriteAllTextAsync(Path.Combine(modelsource, "doc.yaml"), "x");
        await File.WriteAllTextAsync(Path.Combine(fixture.CachePath, "lint-results.json"), "{}");
        await File.WriteAllTextAsync(Path.Combine(fixture.CachePath, "mxlint-v3.19.0-windows-amd64.exe"), "exe");
        await File.WriteAllTextAsync(Path.Combine(fixture.CachePath, "other-tool.json"), "keep");
        await File.WriteAllTextAsync(Path.Combine(fixture.ProjectDir, "App.mpr"), "model");

        await mxlint.Disable(removeFiles: true);

        Assert.False(File.Exists(fixture.ConfigPath));
        Assert.False(Directory.Exists(modelsource));
        Assert.False(File.Exists(Path.Combine(fixture.CachePath, "lint-results.json")));
        Assert.False(File.Exists(Path.Combine(fixture.CachePath, "mxlint-v3.19.0-windows-amd64.exe")));
        Assert.True(File.Exists(Path.Combine(fixture.CachePath, "other-tool.json")));
        Assert.True(File.Exists(Path.Combine(fixture.ProjectDir, "App.mpr")));
        Assert.False(mxlint.IsEnabled());
    }

    [Fact]
    public async Task DisableRemoveFiles_NeverDeletesModelsourceOutsideProject()
    {
        using var fixture = new TestFixture();
        var outside = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "mxlint-outside-" + Guid.NewGuid().ToString("N")[..8])).FullName;
        try
        {
            await File.WriteAllTextAsync(fixture.ConfigPath, $"modelsource: '{outside}'\n");

            await new MxLint(fixture.Model, fixture.LogService).Disable(removeFiles: true);

            Assert.True(Directory.Exists(outside));
        }
        finally
        {
            Directory.Delete(outside, true);
        }
    }
}
