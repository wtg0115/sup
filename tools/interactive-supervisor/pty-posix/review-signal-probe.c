/* Prefix fault injection only here; the V1 binary remains a pure observer. */
#include "relay.h"
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static const char *signal_kind;
static bool prefix_done,signal_seen;
static struct termios initial_input,initial_output;
static int initial_input_flags,initial_output_flags;
static bool signal_prefix_mode(void);
static size_t signal_write_length(size_t length,bool active);
static void signal_after_write(ssize_t count);
static void signal_after_poll(int result,int error,short events);
static int signal_kill(pid_t target,int sig);
static int signal_raise(int sig);
#define REVIEW_BACKPRESSURE_NO_MAIN
#define REVIEW_SIGNAL_FIXTURE
#define kill signal_kill
#define raise signal_raise
#include "review-backpressure-probe.c"
#undef raise
#undef kill
static bool same_terminal(const struct termios *a,const struct termios *b) {
    return a->c_iflag==b->c_iflag && a->c_oflag==b->c_oflag && a->c_cflag==b->c_cflag && a->c_lflag==b->c_lflag &&
        !memcmp(a->c_cc,b->c_cc,sizeof a->c_cc) && cfgetispeed(a)==cfgetispeed(b) && cfgetospeed(a)==cfgetospeed(b);
}
static void record_restore(const char *name) {
    struct termios input,output;bool terminal=tcgetattr(0,&input)==0 && tcgetattr(1,&output)==0 && same_terminal(&initial_input,&input) && same_terminal(&initial_output,&output);
    bool flags=fcntl(0,F_GETFL)==initial_input_flags && fcntl(1,F_GETFL)==initial_output_flags;
    char text[160];snprintf(text,sizeof text,"{\"termios\":%s,\"fd_flags\":%s,\"restored\":%s}",terminal?"true":"false",flags?"true":"false",terminal && flags?"true":"false");publish(name,text);
}
static bool signal_prefix_mode(void) { return strstr(signal_kind,"-prefix-")!=NULL; }
static size_t signal_write_length(size_t length,bool active) { return active && signal_prefix_mode() && !prefix_done?1:length; }
static void signal_after_write(ssize_t count) {
    if(count<=0 || !signal_prefix_mode() || prefix_done) return;
    prefix_done=true;publish("native-prefix.json","{\"prefix\":true}");uint64_t until=platform_monotonic_ms()+1000;
    while(!present("native-prefix-release.json")) { assert(platform_monotonic_ms()<until);struct timespec pause={.tv_nsec=1000000};nanosleep(&pause,NULL); }
    signal_seen=true;
}
static void signal_after_poll(int result,int error,short events) { if((result<0 && error==EINTR) || (events&POLLIN)) signal_seen=true; }
static int signal_kill(pid_t target,int sig) {
    int result=kill(target,sig),saved=errno;
    if(target<0) {
        char path[4096];snprintf(path,sizeof path,"%s/native-group-signals.ndjson",directory);FILE *file=fopen(path,"a");assert(file);
        fprintf(file,"{\"target\":%ld,\"signal\":%d,\"result\":%d}\n",(long)target,sig,result);assert(fclose(file)==0);
    }
    errno=saved;return result;
}
static int signal_raise(int sig) { if(sig==SIGSTOP) record_restore("native-stop-restore.json");return raise(sig); }
int main(int argc,char **argv) {
    if(argc!=4) return 125;
    signal_kind=argv[1];directory=argv[2];observer_directory=open(directory,O_RDONLY|O_DIRECTORY|O_CLOEXEC);if(observer_directory<0) return 125;
    if(present("native-outer-gate.json")) {
        uint64_t until=platform_monotonic_ms()+5000;
        while(!present("native-outer-release.json")) { assert(platform_monotonic_ms()<until);struct timespec pause={.tv_nsec=1000000};nanosleep(&pause,NULL); }
    }
    if(tcgetattr(0,&initial_input)<0 || tcgetattr(1,&initial_output)<0) return 125;
    initial_input_flags=fcntl(0,F_GETFL);initial_output_flags=fcntl(1,F_GETFL);if(initial_input_flags<0 || initial_output_flags<0) return 125;
    char *args[]={argv[0],argv[3],NULL};int code=relay_program(2,args);record_restore("native-final-restore.json");close(observer_directory);return code;
}
